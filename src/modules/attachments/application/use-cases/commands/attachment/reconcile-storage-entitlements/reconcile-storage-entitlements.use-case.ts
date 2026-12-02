import type { BillingEntitlementAnswer } from '../../../../models/billing/billing-entitlement-answer.model.js';
import type { EntitlementReconciliationState } from '../../../../models/billing/entitlement-reconciliation-state.model.js';
import type { BillingEntitlements } from '../../../../ports/outbound/billing/attachment/billing-entitlements.port.js';
import type { EntitlementReconciliationCursor } from '../../../../ports/outbound/persistence/attachment/entitlement-reconciliation-cursor.port.js';
import type { StorageEntitlementDirectory } from '../../../../ports/outbound/persistence/attachment/storage-entitlement-directory.port.js';
import type { ApplyStorageEntitlement } from '../apply-storage-entitlement/apply-storage-entitlement.use-case.js';
import type { ReconcileStorageEntitlementsInput } from './reconcile-storage-entitlements.input.js';
import type { ReconcileStorageEntitlementsOutput } from './reconcile-storage-entitlements.output.js';

/** Organizations read per page of the directory. */
const PAGE_SIZE = 100;

/** Organizations visited per run at most, retries included. */
const ORGANIZATIONS_PER_RUN = 200;

/** Retries a run takes first at most, a tenth of its budget, so they never fill a run. */
const RETRIES_PER_RUN = 20;

/** Failed organizations kept to retry at most; beyond, the next pass of the cursor reaches them. */
const RETRY_CAPACITY = 100;

/** Runs a failed organization is retried in before it waits for the next pass of the cursor. */
const RETRY_RUNS = 3;

/** How one organization ended. */
type Visit =
  'applied' | 'kept' | 'anomaly' | 'failed' | 'tripped' | 'interrupted' | 'unauthorized' | 'outage';

/** The mutable outcome of a run. */
type Outcome = {
  -readonly [
    Member in keyof ReconcileStorageEntitlementsOutput
  ]: ReconcileStorageEntitlementsOutput[Member] extends readonly string[]
    ? string[]
    : ReconcileStorageEntitlementsOutput[Member];
};

/**
 * Recovers the `subscription.changed.v1` snapshots Storage missed (a dead letter, retries used up,
 * a first snapshot never applied) from Billing's signed `getBillingEntitlementInternal`
 * (`openapi/internal/billing-service.yaml`: "Organization and Storage use this snapshot to recover
 * from missing deliveries"). The organizations are those with a projection and those with Storage
 * activity without one, in id order, wrapping to the first after the last. For each, it asks
 * Billing outside any transaction, then applies the snapshot with `ApplyStorageEntitlement`: under
 * the tenant storage quota lock, with the same classifier as the event, so only a strictly newer
 * version changes the projection.
 *
 * The state (the cursor and the retries) lives in PostgreSQL under an exclusive lease
 * (`EntitlementReconciliationCursor`): a run that finds it held does nothing, and the state is saved
 * after every organization, so another worker resumes exactly there if this one stops. A run first
 * retries at most 20 failed organizations, taken from the head of the list; one that fails again
 * goes to its back, for three runs at most, then waits for the next pass of the cursor. It then
 * moves the cursor on, 200 organizations in all. It stops taking work once `input.signal` aborts,
 * which also aborts the Billing call in flight; the cursor moves past an organization only once the
 * run is done with it. Billing refusing Storage itself (its token, issuer or actor) or a circuit
 * breaker already open stops the run at once, before the organization in hand; a request that fails
 * and opens the breaker is charged to its organization as a failure, and the run stops before the
 * next one, so a failing organization never pins the run.
 */
export class ReconcileStorageEntitlements {
  // #region Constructor
  /** Binds the persisted state, the cross-tenant directory, Billing and the tenant command. */
  public constructor(
    private readonly cursor: EntitlementReconciliationCursor,
    private readonly directory: StorageEntitlementDirectory,
    private readonly billing: BillingEntitlements,
    private readonly apply: Pick<ApplyStorageEntitlement, 'execute'>,
  ) {}
  // #endregion

  // #region Methods
  /** Retries the failed organizations, then visits the next ones, until the budget or the signal. */
  public async execute(
    input: ReconcileStorageEntitlementsInput,
  ): Promise<ReconcileStorageEntitlementsOutput> {
    const outcome: Outcome = {
      visited: 0,
      applied: 0,
      failedOrganizationIds: [],
      anomalousOrganizationIds: [],
      interrupted: false,
      contended: false,
      unauthorized: false,
      outage: false,
    };
    const lease = await this.cursor.acquire();
    if (lease === null) return { ...outcome, contended: true };
    let state: EntitlementReconciliationState = lease.state;
    try {
      await this.run(input, outcome, state, async (next) => {
        state = next;
        if (await this.cursor.advance(lease.id, next)) return true;
        outcome.contended = true;
        return false;
      });
    } finally {
      await this.cursor.release(lease.id, state).catch(() => undefined);
    }
    return outcome;
  }

  /** The retries, then the cursor, saving the state after each organization through `save`. */
  private async run(
    input: ReconcileStorageEntitlementsInput,
    outcome: Outcome,
    initial: EntitlementReconciliationState,
    save: (state: EntitlementReconciliationState) => Promise<boolean>,
  ): Promise<void> {
    // Read again after each await: the signal aborts while the run waits.
    const stopped = (): boolean => input.signal.aborted;
    const record = (organizationId: string, visit: Visit): void => {
      outcome.visited += 1;
      if (visit === 'applied') outcome.applied += 1;
      else if (visit === 'anomaly') outcome.anomalousOrganizationIds.push(organizationId);
      else if (visit === 'failed' || visit === 'tripped') {
        outcome.failedOrganizationIds.push(organizationId);
      }
    };
    let after: string | null = initial.after;
    let retries = [...initial.retries];
    // Retried in this run already: the cursor passes them by.
    const retried = new Set<string>();

    for (const retry of initial.retries.slice(0, RETRIES_PER_RUN)) {
      if (stopped()) break;
      const visit = await this.visit(retry.organizationId, input);
      if (visit === 'interrupted') break;
      if (this.stopsTheRun(visit, outcome)) return;
      retried.add(retry.organizationId);
      retries = retries.filter(({ organizationId }) => organizationId !== retry.organizationId);
      if ((visit === 'failed' || visit === 'tripped') && retry.runsLeft > 1) {
        retries.push({ organizationId: retry.organizationId, runsLeft: retry.runsLeft - 1 });
      }
      record(retry.organizationId, visit);
      if (!(await save({ after, retries }))) return;
      if (this.trips(visit, outcome)) return;
    }

    while (outcome.visited < ORGANIZATIONS_PER_RUN && !stopped()) {
      const page = await this.directory.listOrganizations(
        after,
        Math.min(PAGE_SIZE, ORGANIZATIONS_PER_RUN - outcome.visited),
      );
      if (page.length === 0) {
        after = null;
        if (!(await save({ after, retries }))) return;
        break;
      }
      for (const organizationId of page) {
        if (stopped()) break;
        let visit: Visit = 'kept';
        // A pending or just retried organization is not visited twice in a run.
        const pending = retries.some((retry) => retry.organizationId === organizationId);
        if (!pending && !retried.has(organizationId)) {
          visit = await this.visit(organizationId, input);
          if (visit === 'interrupted') break;
          if (this.stopsTheRun(visit, outcome)) return;
          if ((visit === 'failed' || visit === 'tripped') && retries.length < RETRY_CAPACITY) {
            retries = [...retries, { organizationId, runsLeft: RETRY_RUNS }];
          }
          record(organizationId, visit);
        }
        after = organizationId;
        if (!(await save({ after, retries }))) return;
        if (this.trips(visit, outcome)) return;
      }
    }
    outcome.interrupted = stopped();
  }

  /**
   * Whether a visit stops the whole run before its organization, recording why: Billing refusing
   * Storage itself, or a circuit breaker already open (no request was sent). Either holds for every
   * organization, so the organization in hand is neither passed by the cursor nor charged a retry.
   */
  private stopsTheRun(visit: Visit, outcome: Outcome): boolean {
    if (visit === 'unauthorized') outcome.unauthorized = true;
    else if (visit === 'outage') outcome.outage = true;
    else return false;
    return true;
  }

  /**
   * Whether a visit, already recorded and saved as a failure of its organization, stops the run
   * before the next one: its request failed and opened the circuit breaker (`tripped`), so the next
   * organizations would not be asked.
   */
  private trips(visit: Visit, outcome: Outcome): boolean {
    if (visit !== 'tripped') return false;
    outcome.outage = true;
    return true;
  }

  /** Asks Billing for one organization and applies its snapshot. */
  private async visit(
    organizationId: string,
    input: ReconcileStorageEntitlementsInput,
  ): Promise<Visit> {
    const answer: BillingEntitlementAnswer = await this.billing.find(organizationId, input.signal);
    if (input.signal.aborted) return 'interrupted';
    if (
      answer.failure === 'unauthorized' ||
      answer.failure === 'outage' ||
      answer.failure === 'tripped'
    ) {
      return answer.failure;
    }
    if (answer.snapshot === null) return 'failed';
    const { snapshot } = answer;
    try {
      const decision = await input.inOrganization(organizationId, () =>
        this.apply.execute({ organizationId, ...snapshot }),
      );
      if (decision === 'applied') return 'applied';
      return decision === 'conflict' || decision === 'decrease' || decision === 'invalid'
        ? 'anomaly'
        : 'kept';
    } catch {
      return 'failed';
    }
  }
  // #endregion
}
