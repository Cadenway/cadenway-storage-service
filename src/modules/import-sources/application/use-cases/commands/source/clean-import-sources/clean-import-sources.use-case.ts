import type { ImportSourceObjects } from '../../../../ports/outbound/object-storage/source/import-source-objects.port.js';
import type { ImportSourceCleanup } from '../../../../ports/outbound/persistence/source/import-source-cleanup.port.js';
import type { CleanImportSourcesInput } from './clean-import-sources.input.js';
import type { CleanImportSourcesOutput } from './clean-import-sources.output.js';

/** Sources claimed per batch. */
const BATCH_SIZE = 20;

/** Batches per run, so that one run stays bounded. */
const BATCHES_PER_RUN = 10;

/** Delay before a source whose erasure failed is claimed again. */
const LEASE_MS = 5 * 60 * 1000;

/**
 * Erases the objects of the sources whose cleanup is due, deleted ones once no transfer can still
 * write them and the others 48 hours after their transfer expired, then forgets them. A failed
 * erasure keeps the source, which is claimed again after its lease.
 */
export class CleanImportSources {
  // #region Constructor
  /** Binds the system cleanup repository and the object store. */
  public constructor(
    private readonly cleanup: ImportSourceCleanup,
    private readonly objects: ImportSourceObjects,
  ) {}
  // #endregion

  // #region Methods
  /** Runs bounded batches until no source is due. */
  public async execute(input: CleanImportSourcesInput): Promise<CleanImportSourcesOutput> {
    let erased = 0;
    let failures = 0;
    for (let batch = 0; batch < BATCHES_PER_RUN; batch += 1) {
      input.signal.throwIfAborted();
      const leases = await this.cleanup.claim(BATCH_SIZE, LEASE_MS);
      for (const lease of leases) {
        input.signal.throwIfAborted();
        try {
          await this.objects.erase(
            { organizationId: lease.organizationId, uploadId: lease.uploadId },
            input.signal,
          );
        } catch {
          input.signal.throwIfAborted();
          failures += 1;
          continue;
        }
        if (await this.cleanup.forget(lease)) erased += 1;
      }
      if (leases.length < BATCH_SIZE) break;
    }
    return { erased, failures };
  }
  // #endregion
}
