/** One reconciliation of the import fences with the recorded deletions. */
export interface ReconcileImportSourceFencesInput {
  // #region Properties
  /** Aborts the reconciliation. */
  readonly signal: AbortSignal;

  /** Runs tenant work in the context of one organization. */
  readonly inOrganization: <T>(organizationId: string, work: () => Promise<T>) => Promise<T>;
  // #endregion
}
