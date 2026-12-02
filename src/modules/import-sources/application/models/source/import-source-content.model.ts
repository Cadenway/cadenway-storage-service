/** The verified bytes of an import file, streamed once by the caller. */
export interface ImportSourceContent {
  // #region Properties
  /** Exact length of the stream, equal to the declaration. */
  readonly sizeBytes: number;

  /** The bytes; the iteration fails when the object does not deliver exactly `sizeBytes`. */
  readonly chunks: AsyncIterable<Uint8Array>;
  // #endregion

  // #region Methods
  /** Releases the object stream when the caller stops before the end. */
  cancel(): void;
  // #endregion
}
