import type { BillingEntitlementAnswer } from '../../../../models/billing/billing-entitlement-answer.model.js';
import type { BillingEntitlements } from '../../../../ports/outbound/billing/attachment/billing-entitlements.port.js';
import type { StorageEntitlementDirectory } from '../../../../ports/outbound/persistence/attachment/storage-entitlement-directory.port.js';
import type { ApplyStorageEntitlement } from '../apply-storage-entitlement/apply-storage-entitlement.use-case.js';
import type { ReconcileStorageEntitlementsInput } from './reconcile-storage-entitlements.input.js';
import type { ReconcileStorageEntitlementsOutput } from './reconcile-storage-entitlements.output.js';

/** Organizations read per page of the directory. */
const PAGE_SIZE = 100;

/** Organizations visited per run at most, retries included. */
const ORGANIZATIONS_PER_RUN = 200;

/** Failed organizations kept for the next run at most; beyond, the next pass reaches them. */
const RETRY_CAPACITY = 100;

/** Runs a failed organization is retried in before it waits for the next pass of the cursor. */
const RETRY_RUNS = 3;

/** How one organization ended. */
type Visit = 'applied' | 'kept' | 'anomaly' | 'failed' | 'interrupted';

/**
 * Recovers the `subscription.changed.v1` snapshots Storage missed (a dead letter, retries used up,
 * a first snapshot never applied) from Billing's signed `getBillingEntitlementInternal`
 * (`openapi/internal/billing-service.yaml`: "Organization and Storage use this snapshot to recover
 * from missing deliveries"). The organizations are those with a projection and those with Storage
 * activity without one, in id order, from where the previous run of this process stopped, wrapping
 * to the first after the last. For each, it asks Billing outside any transaction, then applies the
 * snapshot with `ApplyStorageEntitlement`: under the tenant storage quota lock, with the same
 * classifier as the event, so only a strictly newer version changes the projection.
 *
 * A run first retries the organizations that failed in the previous runs (at most 100, each for
 * three runs), then moves the cursor on, at most 200 organizations in all. It stops taking work
 * once `input.signal` aborts (the job's cancellation or the deadline its handler sets well inside
 * the job's expiry), which also aborts a Billing call in flight; the cursor only moves past an
 * organization the run finished with, so an interrupted one is visited first next time. The
 * cursor and the retries live in the process: a restart starts from the first organization, which
 * only repeats harmless reads.
 */
export class ReconcileStorageEntitlements {
  // #region Properties
  /** The last organization the cursor finished with, or `null` to start from the first. */
  private after: string | null = null;

  /** Failed organizations to retry, in failure order, with the runs left for each. */
  private readonly retries = new Map<string, number>();
  // #endregion

  // #region Constructor
  /** Binds the cross-tenant directory, Billing and the tenant command. */
  public constructor(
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
    const outcome = {
      visited: 0,
      applied: 0,
      failedOrganizationIds: [] as string[],
      anomalousOrganizationIds: [] as string[],
      interrupted: false,
    };
    const record = (organizationId: string, visit: Visit): void => {
      outcome.visited += 1;
      if (visit === 'applied') outcome.applied += 1;
      else if (visit === 'anomaly') outcome.anomalousOrganizationIds.push(organizationId);
      else if (visit === 'failed') outcome.failedOrganizationIds.push(organizationId);
    };

    // Read again after each await: the signal aborts while the run waits.
    const stopped = (): boolean => input.signal.aborted;
    // Retried in this run already: the cursor passes them by.
    const retried = new Set<string>();
    for (const [organizationId, runsLeft] of [...this.retries]) {
      if (outcome.visited >= ORGANIZATIONS_PER_RUN || stopped()) break;
      const visit = await this.visit(organizationId, input);
      if (visit === 'interrupted') {
        outcome.interrupted = true;
        return outcome;
      }
      this.retries.delete(organizationId);
      retried.add(organizationId);
      if (visit === 'failed' && runsLeft > 1) this.retries.set(organizationId, runsLeft - 1);
      record(organizationId, visit);
    }

    while (outcome.visited < ORGANIZATIONS_PER_RUN && !stopped()) {
      const page = await this.directory.listOrganizations(
        this.after,
        Math.min(PAGE_SIZE, ORGANIZATIONS_PER_RUN - outcome.visited),
      );
      if (page.length === 0) {
        this.after = null;
        break;
      }
      for (const organizationId of page) {
        if (stopped()) break;
        // A pending or just retried organization is not visited twice in a run.
        if (this.retries.has(organizationId) || retried.has(organizationId)) {
          this.after = organizationId;
          continue;
        }
        const visit = await this.visit(organizationId, input);
        if (visit === 'interrupted') break;
        this.after = organizationId;
        if (visit === 'failed') this.keepForRetry(organizationId);
        record(organizationId, visit);
      }
    }
    outcome.interrupted = stopped();
    return outcome;
  }

  /** Asks Billing for one organization and applies its snapshot. */
  private async visit(
    organizationId: string,
    input: ReconcileStorageEntitlementsInput,
  ): Promise<Visit> {
    const answer: BillingEntitlementAnswer = await this.billing.find(organizationId, input.signal);
    if (input.signal.aborted) return 'interrupted';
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

  /** Keeps a failed organization for the next runs, while the retry list has room. */
  private keepForRetry(organizationId: string): void {
    if (this.retries.size < RETRY_CAPACITY) this.retries.set(organizationId, RETRY_RUNS);
  }
  // #endregion
}
