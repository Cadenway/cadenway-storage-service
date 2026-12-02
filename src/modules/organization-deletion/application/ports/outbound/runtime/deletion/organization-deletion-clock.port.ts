/** Current time of the service. */
export interface OrganizationDeletionClock {
  // #region Methods
  /** Returns the current instant. */
  now(): Date;
  // #endregion
}
