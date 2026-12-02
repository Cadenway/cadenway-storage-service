/** Current time of the service, injected so that the domain never reads the clock. */
export interface ImportSourceClock {
  // #region Methods
  /** Returns the current instant. */
  now(): Date;

  /** Waits `ms` milliseconds, rejecting as soon as `signal` aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  // #endregion
}
