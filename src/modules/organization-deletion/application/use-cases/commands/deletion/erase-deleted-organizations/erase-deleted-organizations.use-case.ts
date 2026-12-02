import type { OrganizationErasureClaim } from '../../../../models/deletion/organization-erasure-claim.model.js';
import type { OrganizationErasurePhase } from '../../../../models/deletion/organization-erasure-phase.model.js';
import type { OrganizationDeletionClock } from '../../../../ports/outbound/runtime/deletion/organization-deletion-clock.port.js';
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

/** Turns a run takes at most; an organization can take several turns when no other one waits. */
const TURNS_PER_RUN = 20;

/** Steps of one turn, so one large organization never holds the others back. */
const STEPS_PER_TURN = 20;

/** Duration of one turn, in milliseconds; a step started before its end still completes. */
const TURN_MS = 60_000;

type Counts = { -readonly [Key in keyof EraseDeletedOrganizationsOutput]: number };

/**
 * Erases the deleted organizations whose delay has passed, each under a lease: one bounded step at
 * a time, saving the phase to resume after each completed phase and extending the lease after each
 * step. A worker that stops leaves the organization to the next one once its lease ends, which
 * resumes the saved phase; each step is idempotent, so a step repeated erases nothing twice. A
 * failed step gives the organization back after a backoff and the run moves to the next one.
 *
 * Organizations take turns: a turn ends after `STEPS_PER_TURN` steps or `TURN_MS`, and the
 * organization goes back behind every other due one, so a large organization never takes every
 * slot of a run.
 */
export class EraseDeletedOrganizations {
  // #region Constructor
  /** Binds the lease queue, the erasers of the other modules and the clock of the turns. */
  public constructor(
    private readonly queue: OrganizationErasureQueue,
    private readonly data: OrganizationDataEraser,
    private readonly clock: OrganizationDeletionClock,
  ) {}
  // #endregion

  // #region Methods
  /** Runs until nothing is due, the run limit, or the deadline of the signal. */
  public async execute(
    input: EraseDeletedOrganizationsInput,
  ): Promise<EraseDeletedOrganizationsOutput> {
    const counts: Counts = { steps: 0, erased: 0, failures: 0 };
    for (let turn = 0; turn < TURNS_PER_RUN && !input.signal.aborted; turn += 1) {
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
    const turnEnds = this.clock.now().getTime() + TURN_MS;
    try {
      for (
        let step = 0;
        phase !== null && step < STEPS_PER_TURN && this.clock.now().getTime() < turnEnds;
        step += 1
      ) {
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
