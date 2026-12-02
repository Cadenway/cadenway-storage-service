/** Reads the organizations recorded as deleted for good, in system transactions. */
export interface DeletedOrganizationList {
  // #region Methods
  /**
   * Lists at most `limit` deleted organizations after `after`, in id order.
   *
   * @returns Their ids; fewer than `limit` on the last page.
   */
  listDeleted(after: string | null, limit: number): Promise<readonly string[]>;
  // #endregion
}
