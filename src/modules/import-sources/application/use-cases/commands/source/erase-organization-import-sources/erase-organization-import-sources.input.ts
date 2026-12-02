/** One bounded step of the erasure of a deleted organization's import sources. */
export interface EraseOrganizationImportSourcesInput {
  // #region Properties
  /** The organization of the tenant context, fenced as deleted. */
  readonly organizationId: string;

  /** Stops object storage calls when the job is cancelled. */
  readonly signal: AbortSignal;
  // #endregion
}
