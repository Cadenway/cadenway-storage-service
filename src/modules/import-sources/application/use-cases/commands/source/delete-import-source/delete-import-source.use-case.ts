import type { ImportSourceObjects } from '../../../../ports/outbound/object-storage/source/import-source-objects.port.js';
import type { ImportSourceClock } from '../../../../ports/outbound/runtime/source/import-source-clock.port.js';
import type { ImportSourceUnitOfWork } from '../../../../ports/outbound/transactions/source/import-source-unit-of-work.port.js';
import type { DeleteImportSourceInput } from './delete-import-source.input.js';
import type { DeleteImportSourceOutput } from './delete-import-source.output.js';

/**
 * Deletes an import source when its import ends. The fence commits first: reads and signings
 * refuse the source from then on. The objects are then erased; a failed erasure rejects so that
 * task-service retries, and the cleanup job erases them again once no transfer can still write
 * them. Repeating the call is harmless.
 */
export class DeleteImportSource {
  // #region Constructor
  /** Binds the tenant transaction, the object store and the clock. */
  public constructor(
    private readonly work: ImportSourceUnitOfWork,
    private readonly objects: ImportSourceObjects,
    private readonly clock: ImportSourceClock,
  ) {}
  // #endregion

  // #region Methods
  /** Fences, then erases the organization's source. */
  public async execute(input: DeleteImportSourceInput): Promise<DeleteImportSourceOutput> {
    input.signal.throwIfAborted();
    const found = await this.work.run(input.organizationId, async (store) => {
      const source = await store.lock(input.uploadId);
      if (source === null) return false;
      const deleted = source.delete(this.clock.now());
      if (deleted !== source) await store.save(deleted);
      return true;
    });
    // A source that was never recorded has no transfer, so it has no object either.
    if (!found) return { found };
    await this.objects.erase(
      {
        organizationId: input.organizationId.toLowerCase(),
        uploadId: input.uploadId.toLowerCase(),
      },
      input.signal,
    );
    return { found };
  }
  // #endregion
}
