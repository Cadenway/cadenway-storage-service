/**
 * Fences the data of a deleted organization in the other modules, in the caller's tenant
 * transaction: no upload, completion, verification or late event recreates a row of it.
 */
export interface OrganizationDataFence {
  // #region Methods
  /** Fences the attachments and the logo of the organization; idempotent. */
  fence(organizationId: string): Promise<void>;
  // #endregion
}
