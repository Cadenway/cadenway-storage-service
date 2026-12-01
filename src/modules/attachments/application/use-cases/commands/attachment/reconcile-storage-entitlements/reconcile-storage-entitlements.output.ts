/** What one run of the reconciliation did, with organization ids only, never a limit or a plan. */
export interface ReconcileStorageEntitlementsOutput {
  // #region Properties
  /** Organizations whose snapshot Billing was asked for. */
  readonly visited: number;

  /** Organizations whose newer snapshot was applied. */
  readonly applied: number;

  /**
   * Organizations passed over: Billing confirmed no snapshot, or applying it failed. They are
   * visited again on the next pass of the cursor.
   */
  readonly failedOrganizationIds: readonly string[];

  /** Organizations whose snapshot conflicts with the projection or lowers it outside a Free return. */
  readonly anomalousOrganizationIds: readonly string[];
  // #endregion
}
