/** Counts of one run, without identities. */
export interface EraseFencedOrganizationsOutput {
  // #region Properties
  /** Organizations whose import sources are now erased. */
  readonly erased: number;

  /** Organizations whose step failed and that retry after their lease. */
  readonly failures: number;
  // #endregion
}
