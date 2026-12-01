/** One run of the reconciliation of the byte entitlements with Billing. */
export interface ReconcileStorageEntitlementsInput {
  // #region Properties
  /** Aborts the run between organizations when the job is cancelled or expires. */
  readonly signal: AbortSignal;

  /** Runs tenant work in the context of an organization read from Storage's own projection. */
  readonly inOrganization: <T>(organizationId: string, work: () => Promise<T>) => Promise<T>;
  // #endregion
}
