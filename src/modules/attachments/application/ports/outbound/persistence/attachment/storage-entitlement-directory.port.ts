/** Lists the organizations with a Storage byte entitlement projection, across tenants. */
export interface StorageEntitlementDirectory {
  // #region Methods
  /**
   * One page of organization ids with a projection, in ascending order, after `after`.
   *
   * @param after - The last id of the previous page, or `null` for the first one.
   * @param limit - The page size.
   * @returns At most `limit` ids.
   */
  listProjectedOrganizations(after: string | null, limit: number): Promise<readonly string[]>;
  // #endregion
}
