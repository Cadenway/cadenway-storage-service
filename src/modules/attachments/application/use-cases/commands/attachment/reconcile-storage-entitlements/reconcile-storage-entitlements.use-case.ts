import type { BillingEntitlementAnswer } from '../../../../models/billing/billing-entitlement-answer.model.js';
import type { BillingEntitlements } from '../../../../ports/outbound/billing/attachment/billing-entitlements.port.js';
import type { StorageEntitlementDirectory } from '../../../../ports/outbound/persistence/attachment/storage-entitlement-directory.port.js';
import type { ApplyStorageEntitlement } from '../apply-storage-entitlement/apply-storage-entitlement.use-case.js';
import type { ReconcileStorageEntitlementsInput } from './reconcile-storage-entitlements.input.js';
import type { ReconcileStorageEntitlementsOutput } from './reconcile-storage-entitlements.output.js';

/** Organizations read per page of the projection. */
const PAGE_SIZE = 100;

/** Organizations visited per run at most, so a run stays within its job's expiry. */
const ORGANIZATIONS_PER_RUN = 200;

/**
 * Recovers the `subscription.changed.v1` snapshots Storage missed (a dead letter, retries used up)
 * from Billing's signed `getBillingEntitlementInternal` (`openapi/internal/billing-service.yaml`:
 * "Organization and Storage use this snapshot to recover from missing deliveries"). A run visits
 * the organizations with a projection in id order from where the previous run of this process
 * stopped, at most 200, and wraps to the first after the last one. For each, it asks Billing
 * outside any transaction, then applies the snapshot with `ApplyStorageEntitlement`: under the
 * tenant storage quota lock, with the same classifier as the event, so only a strictly newer
 * version changes the projection and a replay or an older one changes nothing. An organization
 * Billing confirms nothing for, or whose application fails, is passed over and reported by id; the
 * next pass visits it again. The cursor lives in the process: a restart starts from the first
 * organization, which only repeats harmless reads.
 */
export class ReconcileStorageEntitlements {
  // #region Properties
  /** The last organization a run visited, or `null` to start from the first. */
  private after: string | null = null;
  // #endregion

  // #region Constructor
  /** Binds the cross-tenant projection reader, Billing and the tenant command. */
  public constructor(
    private readonly directory: StorageEntitlementDirectory,
    private readonly billing: BillingEntitlements,
    private readonly apply: Pick<ApplyStorageEntitlement, 'execute'>,
  ) {}
  // #endregion

  // #region Methods
  /** Visits the next organizations and applies Billing's newer snapshots. */
  public async execute(
    input: ReconcileStorageEntitlementsInput,
  ): Promise<ReconcileStorageEntitlementsOutput> {
    let visited = 0;
    let applied = 0;
    const failedOrganizationIds: string[] = [];
    const anomalousOrganizationIds: string[] = [];
    while (visited < ORGANIZATIONS_PER_RUN) {
      input.signal.throwIfAborted();
      const page = await this.directory.listProjectedOrganizations(
        this.after,
        Math.min(PAGE_SIZE, ORGANIZATIONS_PER_RUN - visited),
      );
      if (page.length === 0) {
        this.after = null;
        break;
      }
      for (const organizationId of page) {
        input.signal.throwIfAborted();
        this.after = organizationId;
        visited += 1;
        const answer: BillingEntitlementAnswer = await this.billing.find(organizationId);
        if (answer.snapshot === null) {
          failedOrganizationIds.push(organizationId);
          continue;
        }
        const { snapshot } = answer;
        try {
          const decision = await input.inOrganization(organizationId, () =>
            this.apply.execute({ organizationId, ...snapshot }),
          );
          if (decision === 'applied') applied += 1;
          else if (decision === 'conflict' || decision === 'decrease' || decision === 'invalid') {
            anomalousOrganizationIds.push(organizationId);
          }
        } catch {
          failedOrganizationIds.push(organizationId);
        }
      }
    }
    return { visited, applied, failedOrganizationIds, anomalousOrganizationIds };
  }
  // #endregion
}
