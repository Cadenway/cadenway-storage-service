/** The original signed transfer, returned again only to a repeat of its exact declaration. */
export interface ImportSourceCapability {
  // #region Properties
  /** Upload id allocated by task-service. */
  readonly uploadId: string;

  /** Multipart destination and the form fields to append unchanged before the file. */
  readonly method: 'POST';
  readonly url: string;
  readonly fields: Readonly<Record<string, string>>;

  /** Exclusive expiry of the transfer, as an ISO 8601 instant. */
  readonly expiresAt: string;
  // #endregion
}
