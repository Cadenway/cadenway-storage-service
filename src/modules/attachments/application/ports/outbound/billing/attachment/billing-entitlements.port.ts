import type { BillingEntitlementAnswer } from '../../../../models/billing/billing-entitlement-answer.model.js';

/** Reads the committed entitlement Billing holds for an organization, outside any transaction. */
export interface BillingEntitlements {
  // #region Methods
  /**
   * Reads the current entitlement snapshot of an organization.
   *
   * @param organizationId - The organization, signed in the token as its claim.
   * @param signal - Aborts the call, as `unavailable`, when the caller's deadline is reached.
   * @returns The snapshot, or why Billing confirmed none.
   */
  find(organizationId: string, signal: AbortSignal): Promise<BillingEntitlementAnswer>;
  // #endregion
}
