/** Lists, across tenants, the organizations whose byte entitlement Storage reconciles. */
export interface StorageEntitlementDirectory {
  // #region Methods
  /**
   * One page of organization ids, in ascending order, after `after`: the organizations with a byte
   * entitlement projection and those with Storage activity (attachments or Intake reservations)
   * without one, each once.
   *
   * @param after - The last id of the previous page, or `null` for the first one.
   * @param limit - The page size.
   * @returns At most `limit` ids.
   */
  listOrganizations(after: string | null, limit: number): Promise<readonly string[]>;
  // #endregion
}
