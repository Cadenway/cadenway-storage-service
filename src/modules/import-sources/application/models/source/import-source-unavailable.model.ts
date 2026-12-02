/** Signals a retryable database or object storage failure without private object details. */
export class ImportSourceUnavailable extends Error {
  // #region Constructor
  /** Builds the redacted failure. */
  public constructor() {
    super('Import sources are temporarily unavailable.');
    this.name = 'ImportSourceUnavailable';
  }
  // #endregion
}
