/** Erases the objects of an organization deleted for good, outside any database transaction. */
export interface AttachmentOrganizationObjectEraser {
  // #region Methods
  /**
   * Erases one bounded page of the objects under `org/<organizationId>/` and its restore proofs,
   * every version and delete marker on version-aware storage.
   *
   * @returns Whether both prefixes were already empty.
   */
  eraseOrganizationObjects(organizationId: string, signal: AbortSignal): Promise<boolean>;

  /** Erases every version of one opaque Intake key of the organization; a missing key is erased. */
  eraseIntakeObjectHistory(
    organizationId: string,
    objectKey: string,
    signal: AbortSignal,
  ): Promise<void>;
  // #endregion
}
