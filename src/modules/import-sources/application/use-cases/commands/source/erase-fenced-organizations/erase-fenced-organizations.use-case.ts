import type { ImportSourceFenceQueue } from '../../../../ports/outbound/persistence/source/import-source-fence-queue.port.js';
import type { EraseOrganizationImportSources } from '../erase-organization-import-sources/erase-organization-import-sources.use-case.js';
import type { EraseFencedOrganizationsInput } from './erase-fenced-organizations.input.js';
import type { EraseFencedOrganizationsOutput } from './erase-fenced-organizations.output.js';

/** Organizations one run takes at most. */
const ORGANIZATIONS_PER_RUN = 5;

/** Steps of one organization per run, so a large one never holds the others back. */
const STEPS_PER_ORGANIZATION = 20;

/** Lease of a claimed organization, also the backoff after a failed step. */
const LEASE_MS = 5 * 60 * 1000;

/**
 * Erases the import objects and sources of the organizations fenced as deleted for good once
 * their delay has passed, whether the fence came from the deletion itself or from the start-up
 * reconciliation of deletions recorded before. Each step is idempotent; an organization not done
 * within its steps goes back behind the others, and a failed one waits for its lease.
 */
export class EraseFencedOrganizations {
  // #region Constructor
  /** Binds the fence queue and the per-organization erasure. */
  public constructor(
    private readonly queue: ImportSourceFenceQueue,
    private readonly erase: Pick<EraseOrganizationImportSources, 'execute'>,
  ) {}
  // #endregion

  // #region Methods
  /** Runs bounded steps for at most five due organizations. */
  public async execute(
    input: EraseFencedOrganizationsInput,
  ): Promise<EraseFencedOrganizationsOutput> {
    let erased = 0;
    let failures = 0;
    for (let turn = 0; turn < ORGANIZATIONS_PER_RUN; turn += 1) {
      input.signal.throwIfAborted();
      const organizationId = await this.queue.claim(LEASE_MS);
      if (organizationId === null) break;
      try {
        let done = false;
        for (let step = 0; step < STEPS_PER_ORGANIZATION && !done; step += 1) {
          input.signal.throwIfAborted();
          done = (
            await input.inOrganization(organizationId, () =>
              this.erase.execute({ organizationId, signal: input.signal }),
            )
          ).done;
        }
        if (done) {
          await this.queue.finish(organizationId);
          erased += 1;
        } else {
          await this.queue.release(organizationId);
        }
      } catch (error) {
        if (input.signal.aborted) throw error;
        failures += 1;
      }
    }
    return { erased, failures };
  }
  // #endregion
}
