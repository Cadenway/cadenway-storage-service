/** Counts of one recovery run, without any organization data. */
export interface RecoverDeletedOrganizationsOutput {
  // #region Properties
  /** Pages read. */
  readonly pages: number;

  /** Deletions this run recorded, missed by the event consumer. */
  readonly recovered: number;

  /** Tombstones whose application failed in this run, kept to be tried again. */
  readonly failed: number;

  /** Whether another worker held the cursor, so this run did nothing. */
  readonly contended: boolean;
  // #endregion
}
