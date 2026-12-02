/** Declaration and transfer of a signed import file. */
export interface ImportSourceFile {
  // #region Properties
  /** Account that reserved the upload and alone may have its transfer signed. */
  readonly uploaderUserId: string;

  /** Declared name, media type and exact byte length. */
  readonly fileName: string;
  readonly contentType: string;
  readonly sizeBytes: number;

  /** Exclusive expiry of the task-service reservation. */
  readonly expiresAt: Date;

  /** Exclusive expiry of the signed transfer, at most five minutes after its signing. */
  readonly transferExpiresAt: Date;
  // #endregion
}
