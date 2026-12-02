/** Counts of one erasure run, without any organization data. */
export interface EraseDeletedOrganizationsOutput {
  // #region Properties
  /** Steps that advanced an erasure. */
  readonly steps: number;

  /** Organizations whose erasure completed. */
  readonly erased: number;

  /** Organizations whose step failed; each waits for a backoff, then resumes. */
  readonly failures: number;
  // #endregion
}
