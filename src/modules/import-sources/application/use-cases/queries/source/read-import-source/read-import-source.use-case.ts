import { ImportSourceError } from '../../../../../domain/errors/source/import-source.error.js';
import type { ImportSourceObjects } from '../../../../ports/outbound/object-storage/source/import-source-objects.port.js';
import type { ImportSourceUnitOfWork } from '../../../../ports/outbound/transactions/source/import-source-unit-of-work.port.js';
import type { ReadImportSourceInput } from './read-import-source.input.js';
import type { ReadImportSourceOutput } from './read-import-source.output.js';

/**
 * Reads the file of the organization's import source after checking its length and detected type
 * against the declaration. A source of another organization is not found.
 */
export class ReadImportSource {
  // #region Constructor
  /** Binds the tenant transaction and the object store. */
  public constructor(
    private readonly work: ImportSourceUnitOfWork,
    private readonly objects: ImportSourceObjects,
  ) {}
  // #endregion

  // #region Methods
  /**
   * Opens the stored bytes outside the database transaction.
   *
   * @throws {ImportSourceError} `not-found`, `upload-not-ready` or `upload-metadata-mismatch`.
   */
  public async execute(input: ReadImportSourceInput): Promise<ReadImportSourceOutput> {
    input.signal.throwIfAborted();
    const source = await this.work.run(input.organizationId, (store) => store.find(input.uploadId));
    if (source === null) throw new ImportSourceError('not-found');
    source.requireReadable();
    const { organizationId, uploadId, contentType, sizeBytes } = source.snapshot;
    const opening = await this.objects.open(
      { organizationId, uploadId, contentType, sizeBytes },
      input.signal,
    );
    if (opening.status === 'missing') throw new ImportSourceError('upload-not-ready');
    if (opening.status === 'mismatch') throw new ImportSourceError('upload-metadata-mismatch');
    return { content: opening.content };
  }
  // #endregion
}
