import type { OrganizationErasureClaim } from '../../../../models/deletion/organization-erasure-claim.model.js';
import type { OrganizationErasurePhase } from '../../../../models/deletion/organization-erasure-phase.model.js';
import type { OrganizationErasureQueue } from '../../../../ports/outbound/persistence/deletion/organization-erasure-queue.port.js';
import type { OrganizationDataEraser } from '../../../../ports/outbound/storage/deletion/organization-data-eraser.port.js';
import type { EraseDeletedOrganizationsInput } from './erase-deleted-organizations.input.js';
import type { EraseDeletedOrganizationsOutput } from './erase-deleted-organizations.output.js';

/** The phases in order. */
const PHASES: readonly OrganizationErasurePhase[] = [
  'attachment-objects',
  'intake-objects',
  'logos',
  'attachment-records',
];

/** Organizations a run takes at most. */
const ORGANIZATIONS_PER_RUN = 20;

/** Steps one organization takes at most per run, so one large organization never holds the run. */
const STEPS_PER_ORGANIZATION = 200;

type Counts = { -readonly [Key in keyof EraseDeletedOrganizationsOutput]: number };

/**
 * Erases the deleted organizations whose delay has passed, each under a lease: one bounded step at
 * a time, saving the phase to resume after each completed phase and extending the lease after each
 * step. A worker that stops leaves the organization to the next one once its lease ends, which
 * resumes the saved phase; each step is idempotent, so a step repeated erases nothing twice. A
 * failed step gives the organization back after a backoff and the run moves to the next one.
 */
export class EraseDeletedOrganizations {
  // #region Constructor
  /** Binds the lease queue and the erasers of the other modules. */
  public constructor(
    private readonly queue: OrganizationErasureQueue,
    private readonly data: OrganizationDataEraser,
  ) {}
  // #endregion

  // #region Methods
  /** Runs until nothing is due, the run limit, or the deadline of the signal. */
  public async execute(
    input: EraseDeletedOrganizationsInput,
  ): Promise<EraseDeletedOrganizationsOutput> {
    const counts: Counts = { steps: 0, erased: 0, failures: 0 };
    for (let taken = 0; taken < ORGANIZATIONS_PER_RUN && !input.signal.aborted; taken += 1) {
      const claim = await this.queue.claimNext();
      if (claim === null) break;
      await this.eraseOne(claim, input, counts);
    }
    return counts;
  }

  private async eraseOne(
    claim: OrganizationErasureClaim,
    { signal, inOrganization }: EraseDeletedOrganizationsInput,
    counts: Counts,
  ): Promise<void> {
    let phase: OrganizationErasurePhase | null = claim.phase;
    try {
      for (let step = 0; phase !== null && step < STEPS_PER_ORGANIZATION; step += 1) {
        signal.throwIfAborted();
        const current: OrganizationErasurePhase = phase;
        const done: boolean = await inOrganization(claim.organizationId, (): Promise<boolean> =>
          this.data.erase(claim.organizationId, current, signal),
        );
        counts.steps += 1;
        phase = done ? (PHASES[PHASES.indexOf(current) + 1] ?? null) : current;
        const held =
          phase === null ? await this.queue.finish(claim) : await this.queue.advance(claim, phase);
        if (!held) return;
        if (phase === null) counts.erased += 1;
      }
      await this.queue.release(claim, false);
    } catch (error) {
      counts.failures += 1;
      await this.queue.release(claim, true).catch(() => undefined);
      if (signal.aborted) throw error;
    }
  }
  // #endregion
}
