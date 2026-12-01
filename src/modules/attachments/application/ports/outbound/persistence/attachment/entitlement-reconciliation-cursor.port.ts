import type { EntitlementReconciliationLease } from '../../../../models/billing/entitlement-reconciliation-lease.model.js';
import type { EntitlementReconciliationState } from '../../../../models/billing/entitlement-reconciliation-state.model.js';

/**
 * Persists the service-wide state of the byte entitlement reconciliation under a short exclusive
 * lease, so one worker runs at a time and another resumes where it stopped.
 */
export interface EntitlementReconciliationCursor {
  // #region Methods
  /** Claims the state when no live lease holds it, or answers `null`. */
  acquire(): Promise<EntitlementReconciliationLease | null>;

  /** Saves the state while the lease is still live; `false` once it was lost (compare-and-set). */
  advance(leaseId: string, state: EntitlementReconciliationState): Promise<boolean>;

  /** Saves the state and gives the lease up, if it is still this one. */
  release(leaseId: string, state: EntitlementReconciliationState): Promise<void>;
  // #endregion
}
