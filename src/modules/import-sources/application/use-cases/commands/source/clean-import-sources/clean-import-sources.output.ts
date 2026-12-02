/** Counts of one cleanup run, without identities. */
export interface CleanImportSourcesOutput {
  // #region Properties
  /** Sources whose objects were erased and that were forgotten. */
  readonly erased: number;

  /** Sources whose erasure failed and that retry after their lease. */
  readonly failures: number;
  // #endregion
}
