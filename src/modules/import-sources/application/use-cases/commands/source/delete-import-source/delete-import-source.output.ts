/** Whether this call found a source; an absent source is deleted all the same. */
export interface DeleteImportSourceOutput {
  // #region Properties
  /** True when a source existed, whether or not it was already deleted. */
  readonly found: boolean;
  // #endregion
}
