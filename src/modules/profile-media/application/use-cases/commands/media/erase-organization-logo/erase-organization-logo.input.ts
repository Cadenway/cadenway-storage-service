/** One bounded step of the erasure of a deleted organization's logo media. */
export interface EraseOrganizationLogoInput {
  // #region Properties
  /** The organization of the tenant context, whose logo owner is fenced as deleted. */
  readonly organizationId: string;

  /** Stops object storage calls when the job is cancelled. */
  readonly signal: AbortSignal;
  // #endregion
}
