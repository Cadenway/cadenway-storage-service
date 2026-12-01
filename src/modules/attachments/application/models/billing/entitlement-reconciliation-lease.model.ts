import type { EntitlementReconciliationState } from './entitlement-reconciliation-state.model.js';

/** One worker's exclusive hold on the reconciliation state, with the state it resumes from. */
export interface EntitlementReconciliationLease {
  // #region Properties
  /** Ownership token, new on each acquisition; writes under another one change nothing. */
  readonly id: string;

  /** The state the previous owner persisted last. */
  readonly state: EntitlementReconciliationState;
  // #endregion
}
