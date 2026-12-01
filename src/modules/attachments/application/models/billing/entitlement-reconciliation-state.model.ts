/**
 * Where the reconciliation of the byte entitlements stands, persisted between runs and workers:
 * the last organization the cursor finished with (`null` before the first one), and the failed
 * organizations to retry first, in order, each with the runs left to retry it in.
 */
export interface EntitlementReconciliationState {
  // #region Properties
  /** The last organization the cursor finished with, or `null` to start from the first. */
  readonly after: string | null;

  /** Organizations to retry first, oldest first, at most 100. */
  readonly retries: readonly { readonly organizationId: string; readonly runsLeft: number }[];
  // #endregion
}
