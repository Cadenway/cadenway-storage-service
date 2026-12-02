/** One run of the recovery of missed deletions. */
export interface RecoverDeletedOrganizationsInput {
  // #region Properties
  /** Aborts the run at its deadline or when the job is cancelled. */
  readonly signal: AbortSignal;

  /** Runs tenant work in the context of one organization. */
  readonly inOrganization: <T>(organizationId: string, work: () => Promise<T>) => Promise<T>;
  // #endregion
}
