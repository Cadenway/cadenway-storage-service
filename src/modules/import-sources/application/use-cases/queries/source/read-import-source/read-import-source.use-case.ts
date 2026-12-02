import { ImportSourceError } from '../../../../../domain/errors/source/import-source.error.js';
import { ImportSourceUnavailable } from '../../../../models/source/import-source-unavailable.model.js';
import type { ImportSourceObjects } from '../../../../ports/outbound/object-storage/source/import-source-objects.port.js';
import type { ImportSourceClock } from '../../../../ports/outbound/runtime/source/import-source-clock.port.js';
import type { ImportSourceUnitOfWork } from '../../../../ports/outbound/transactions/source/import-source-unit-of-work.port.js';
import type { ReadImportSourceInput } from './read-import-source.input.js';
import type { ReadImportSourceOutput } from './read-import-source.output.js';

/**
 * Reads the file of the organization's import source. The first read publishes a verified,
 * write-once copy of the staged transfer; every read then streams that copy, so each read returns
 * the same bytes. A source of another organization, deleted, or past its retention is not found.
 *
 * The promotion is fenced durably: it is recorded in a committed transaction before the copy and
 * cleared after the outcome is recorded, so the cleanup never forgets a source whose copy may
 * still land. An ambiguous promotion stays recorded until it has surely ended.
 */
export class ReadImportSource {
  // #region Constructor
  /** Binds the tenant transaction, the object store and the clock. */
  public constructor(
    private readonly work: ImportSourceUnitOfWork,
    private readonly objects: ImportSourceObjects,
    private readonly clock: ImportSourceClock,
  ) {}
  // #endregion

  // #region Methods
  /**
   * Opens the stored bytes, publishing them first when needed, outside any database transaction.
   *
   * @throws {ImportSourceError} `not-found`, `upload-not-ready` or `upload-metadata-mismatch`.
   */
  public async execute(input: ReadImportSourceInput): Promise<ReadImportSourceOutput> {
    input.signal.throwIfAborted();
    const { organizationId, uploadId } = input;
    const claimed = await this.work.run(organizationId, async (store) => {
      const entry = await store.lock(uploadId);
      if (entry === null) throw new ImportSourceError('not-found');
      const file = entry.source.requireReadable(this.clock.now());
      if (entry.storedEtag === null) await store.beginPromotion(uploadId);
      return { file, storedEtag: entry.storedEtag };
    });
    const target = {
      organizationId: organizationId.toLowerCase(),
      uploadId: uploadId.toLowerCase(),
      contentType: claimed.file.contentType,
      sizeBytes: claimed.file.sizeBytes,
    };
    let etag = claimed.storedEtag;
    if (etag === null) {
      // An unknown failure leaves the promotion recorded until it has surely ended.
      const promotion = await this.objects.promote(target, input.signal);
      etag = await this.work.run(organizationId, async (store) => {
        const entry = await store.lock(uploadId);
        if (entry === null) throw new ImportSourceUnavailable();
        if (promotion.status !== 'stored') {
          await store.abandonPromotion(uploadId);
          return null;
        }
        // A deletion during the copy keeps the promotion recorded for the cleanup to wait on.
        const stored = entry.source.store();
        await store.completePromotion(stored, promotion.etag);
        return promotion.etag;
      });
      if (etag === null) {
        throw new ImportSourceError(
          promotion.status === 'missing' ? 'upload-not-ready' : 'upload-metadata-mismatch',
        );
      }
    }
    return { content: await this.objects.open({ ...target, etag }, input.signal) };
  }
  // #endregion
}
