/** A tombstone of the export whose application failed, kept with the cursor to try again. */
export interface RecoveryRetry {
  // #region Properties
  /** The organization deleted for good. */
  readonly organizationId: string;

  /** When its final deletion committed, as the export gave it. */
  readonly deletedAt: Date;
  // #endregion
}
