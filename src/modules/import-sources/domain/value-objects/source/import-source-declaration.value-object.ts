/** Trusted declaration the gateway copies from the task-service reservation. */
export interface ImportSourceDeclaration {
  // #region Properties
  /** Organization and task-service upload id that identify the source. */
  readonly organizationId: string;
  readonly uploadId: string;

  /** Account that reserved the upload and alone may have its transfer signed. */
  readonly uploaderUserId: string;

  /** Declared name, media type and exact byte length. */
  readonly fileName: string;
  readonly contentType: string;
  readonly sizeBytes: number;

  /** Exclusive expiry of the task-service reservation. */
  readonly expiresAt: Date;
  // #endregion
}
