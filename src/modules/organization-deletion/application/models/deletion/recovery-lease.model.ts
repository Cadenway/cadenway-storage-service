/** The recovery cursor leased by one worker. */
export interface RecoveryLease {
  // #region Properties
  /** The lease its saves are compared against. */
  readonly id: string;

  /** Where the previous run stopped: the cursor of its last page, `null` from the first one. */
  readonly cursor: string | null;
  // #endregion
}
