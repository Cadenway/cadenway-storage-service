import { ImportSourceError } from '../../../../../domain/errors/source/import-source.error.js';
import type { ImportSourceFile } from '../../../../../domain/value-objects/source/import-source-file.value-object.js';
import { ImportSourceUnavailable } from '../../../../models/source/import-source-unavailable.model.js';
import type { ImportSourceObjects } from '../../../../ports/outbound/object-storage/source/import-source-objects.port.js';
import type { ImportSourceClock } from '../../../../ports/outbound/runtime/source/import-source-clock.port.js';
import type { ImportSourceUnitOfWork } from '../../../../ports/outbound/transactions/source/import-source-unit-of-work.port.js';
import type { ReadImportSourceInput } from './read-import-source.input.js';
import type { ReadImportSourceOutput } from './read-import-source.output.js';

/** Longest wait for another read's promotion before answering that Storage is busy. */
const PROMOTION_WAIT_MS = 20_000;

/** Interval between two checks of another read's promotion. */
const PROMOTION_POLL_MS = 250;

/** What the locked row allows: stream a published copy, promote it, or wait for another owner. */
type ReadStep =
  | { readonly kind: 'stored'; readonly file: ImportSourceFile; readonly etag: string }
  | { readonly kind: 'promote'; readonly file: ImportSourceFile; readonly token: string }
  | { readonly kind: 'wait' };

/** Recorded outcome of an owned promotion. */
type Outcome =
  | { readonly kind: 'missing' | 'mismatch' | 'deleted' | 'lost' }
  | { readonly kind: 'stored'; readonly etag: string };

/**
 * Reads the file of the organization's import source. The first read publishes a verified,
 * write-once copy of the staged transfer; every read then streams that copy, so each read returns
 * the same bytes. A source of another organization, deleted, or past its retention is not found.
 *
 * A promotion has a single owner: it is claimed with a token and a lease under the row lock, in a
 * committed transaction before any copy, and only its owner completes or releases it once the
 * outcome is known. An ambiguous outcome keeps the claim until its lease has passed, so the cleanup
 * never forgets the source while a copy may still land. A read that finds another live promotion
 * waits for its outcome, then streams the published copy or claims the promotion itself; after 20
 * seconds it answers that Storage is unavailable, which task-service retries.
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
    const waitUntil = this.clock.now().getTime() + PROMOTION_WAIT_MS;
    for (;;) {
      const step = await this.next(input);
      if (step.kind === 'wait') {
        if (this.clock.now().getTime() >= waitUntil) throw new ImportSourceUnavailable();
        await this.clock.sleep(PROMOTION_POLL_MS, input.signal);
        continue;
      }
      const etag = step.kind === 'stored' ? step.etag : await this.promote(input, step);
      if (etag === null) continue;
      return {
        content: await this.objects.open({ ...this.target(input, step.file), etag }, input.signal),
      };
    }
  }

  /** Locks the row and decides, claiming the promotion when it is free. */
  private next({ organizationId, uploadId }: ReadImportSourceInput): Promise<ReadStep> {
    return this.work.run(organizationId, async (store) => {
      const entry = await store.lock(uploadId);
      if (entry === null) throw new ImportSourceError('not-found');
      const file = entry.source.requireReadable(this.clock.now());
      if (entry.storedEtag !== null) return { kind: 'stored', file, etag: entry.storedEtag };
      const token = await store.claimPromotion(uploadId);
      return token === null ? { kind: 'wait' } : { kind: 'promote', file, token };
    });
  }

  /**
   * Runs the owned promotion and records its known outcome.
   *
   * @returns The published ETag, or `null` when another owner took over an expired claim.
   */
  private async promote(
    input: ReadImportSourceInput,
    { file, token }: { readonly file: ImportSourceFile; readonly token: string },
  ): Promise<string | null> {
    const { organizationId, uploadId } = input;
    // An unknown failure keeps the claim until its lease has passed.
    const promotion = await this.objects.promote(this.target(input, file), input.signal);
    const outcome = await this.work.run(organizationId, async (store): Promise<Outcome> => {
      const entry = await store.lock(uploadId);
      if (entry === null) throw new ImportSourceUnavailable();
      if (promotion.status !== 'stored') {
        await store.releasePromotion(uploadId, token);
        return { kind: promotion.status };
      }
      if (entry.source.snapshot.status === 'deleted') {
        // The copy is known; the cleanup of the deleted source erases both keys.
        await store.releasePromotion(uploadId, token);
        return { kind: 'deleted' };
      }
      if (!(await store.completePromotion(entry.source.store(), token, promotion.etag))) {
        return entry.storedEtag === null
          ? { kind: 'lost' }
          : { kind: 'stored', etag: entry.storedEtag };
      }
      return { kind: 'stored', etag: promotion.etag };
    });
    switch (outcome.kind) {
      case 'missing':
        throw new ImportSourceError('upload-not-ready');
      case 'mismatch':
        throw new ImportSourceError('upload-metadata-mismatch');
      case 'deleted':
        throw new ImportSourceError('not-found');
      case 'lost':
        return null;
      case 'stored':
        return outcome.etag;
    }
  }

  private target(
    { organizationId, uploadId }: ReadImportSourceInput,
    file: ImportSourceFile,
  ): {
    readonly organizationId: string;
    readonly uploadId: string;
    readonly contentType: string;
    readonly sizeBytes: number;
  } {
    return {
      organizationId: organizationId.toLowerCase(),
      uploadId: uploadId.toLowerCase(),
      contentType: file.contentType,
      sizeBytes: file.sizeBytes,
    };
  }
  // #endregion
}
