import { ImportSource } from '../../../../../domain/aggregates/source/import-source.aggregate.js';
import { ImportSourceUnavailable } from '../../../../models/source/import-source-unavailable.model.js';
import type { ImportSourceObjects } from '../../../../ports/outbound/object-storage/source/import-source-objects.port.js';
import type { ImportSourceClock } from '../../../../ports/outbound/runtime/source/import-source-clock.port.js';
import type { ImportSourceUnitOfWork } from '../../../../ports/outbound/transactions/source/import-source-unit-of-work.port.js';
import type { DeleteImportSourceInput } from './delete-import-source.input.js';
import type { DeleteImportSourceOutput } from './delete-import-source.output.js';

/**
 * Deletes an import source when its import ends. The fence commits first: reads and signings
 * refuse the source from then on. An upload id never signed gets a tombstone on the same row a
 * first signing inserts, so a delayed or concurrent first signing is refused. The objects of a
 * signed source are then erased; a failed erasure rejects so that task-service retries, and the
 * cleanup job erases them again once no transfer or promotion can still write them. Repeating the
 * call is harmless.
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
    const signed = await this.work.run(input.organizationId, async (store) => {
      const now = this.clock.now();
      let entry = await store.lock(input.uploadId);
      if (entry === null) {
        if (
          await store.insertTombstone(
            ImportSource.tombstone(input.organizationId, input.uploadId, now),
          )
        ) {
          return null;
        }
        // A first signing inserted the source first and has committed: fence it.
        entry = await store.lock(input.uploadId);
        if (entry === null) throw new ImportSourceUnavailable();
      }
      const deleted = entry.source.delete(now);
      if (deleted !== entry.source) await store.save(deleted);
      return deleted.snapshot;
    });
    // A tombstone has no transfer, so it has no object either.
    if (signed === null) return { found: false };
    if (signed.file === null) return { found: true };
    await this.objects.erase(
      { organizationId: signed.organizationId, uploadId: signed.uploadId },
      input.signal,
    );
    return { found: true };
  }
  // #endregion
}
