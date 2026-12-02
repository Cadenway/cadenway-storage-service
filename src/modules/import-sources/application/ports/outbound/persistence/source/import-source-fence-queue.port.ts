/** System access to the fenced organizations whose import objects are still to erase. */
export interface ImportSourceFenceQueue {
  // #region Methods
  /**
   * Leases the fenced organization whose erasure has waited longest past its delay, skipping one
   * another worker holds, for `leaseMs`.
   *
   * @returns The organization, or `null` when none is due.
   */
  claim(leaseMs: number): Promise<string | null>;

  /** Records that nothing of the organization's import sources is left. */
  finish(organizationId: string): Promise<void>;

  /** Makes the organization due again at once, behind every other due one. */
  release(organizationId: string): Promise<void>;
  // #endregion
}
