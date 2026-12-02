/** Bounds and tenant context of one run of the erasure of fenced organizations. */
export interface EraseFencedOrganizationsInput {
  // #region Properties
  /** Stops the run; a claimed organization waits for its lease. */
  readonly signal: AbortSignal;

  /** Runs tenant work in the context of an organization read from Storage's own database. */
  readonly inOrganization: <T>(organizationId: string, work: () => Promise<T>) => Promise<T>;
  // #endregion
}
