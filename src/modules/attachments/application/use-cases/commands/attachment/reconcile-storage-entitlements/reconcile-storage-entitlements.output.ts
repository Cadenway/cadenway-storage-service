/** What one run of the reconciliation did, with organization ids only, never a limit or a plan. */
export interface ReconcileStorageEntitlementsOutput {
  // #region Properties
  /** Organizations whose snapshot Billing was asked for. */
  readonly visited: number;

  /** Organizations whose newer snapshot was applied. */
  readonly applied: number;

  /**
   * Organizations passed over: Billing confirmed no snapshot, or applying it failed. They are
   * retried in the next runs, then on the next pass of the cursor.
   */
  readonly failedOrganizationIds: readonly string[];

  /** Organizations whose snapshot conflicts with the projection or lowers it outside a Free return. */
  readonly anomalousOrganizationIds: readonly string[];

  /** Whether the run stopped on its signal (the deadline or a cancellation) before its budget. */
  readonly interrupted: boolean;

  /** Whether another worker held the state, so this run did nothing, or took it over meanwhile. */
  readonly contended: boolean;

  /** Whether Billing refused Storage itself (token, issuer or actor), which stopped the run at once. */
  readonly unauthorized: boolean;

  /**
   * Whether the circuit breaker of the Billing client was open, which stopped the run before the
   * organization in hand, unchecked and its retries kept.
   */
  readonly outage: boolean;
  // #endregion
}
