/** Current time of the service, injected so that the domain never reads the clock. */
export interface ImportSourceClock {
  // #region Methods
  /** Returns the current instant. */
  now(): Date;
  // #endregion
}
