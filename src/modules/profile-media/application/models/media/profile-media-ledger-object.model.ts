/** A physical object named by the ledger of one upload: its staging copy or one candidate. */
export interface ProfileMediaLedgerObject {
  // #region Properties
  /** The upload, also the identity of its staging object. */
  readonly uploadId: string;

  /** The upload for its staging object, a candidate otherwise. */
  readonly objectId: string;
  // #endregion
}
