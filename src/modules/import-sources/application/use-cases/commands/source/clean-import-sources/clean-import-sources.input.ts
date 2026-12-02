/** Bounds of one cleanup run. */
export interface CleanImportSourcesInput {
  // #region Properties
  /** Aborts the run, leaving the claimed sources to their lease. */
  readonly signal: AbortSignal;
  // #endregion
}
