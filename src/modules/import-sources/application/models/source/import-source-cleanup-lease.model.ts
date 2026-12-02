/** A due source claimed by the cleanup job until `leasedUntil`. */
export interface ImportSourceCleanupLease {
  // #region Properties
  /** Organization and upload id of the source whose objects are erased. */
  readonly organizationId: string;
  readonly uploadId: string;

  /** Due time written by the claim; the source is forgotten only if it is still this one. */
  readonly leasedUntil: Date;
  // #endregion
}
