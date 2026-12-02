import type { ImportSourceCapability } from '../../../../models/source/import-source-capability.model.js';
import type { ImportSourceOpening } from '../../../../models/source/import-source-opening.model.js';

export { ImportSourceUnavailable } from '../../../../models/source/import-source-unavailable.model.js';

/**
 * Objects of the import sources, under a prefix of their own outside attachments and profile
 * media. Failures reject with `ImportSourceUnavailable`.
 */
export interface ImportSourceObjects {
  // #region Methods
  /**
   * Signs one multipart transfer to the source's staging key with the declared media type and
   * exact length. Signing is local: it sends no request to object storage.
   *
   * @returns A capability that expires at `expiresAt`, at most five minutes after `now`.
   */
  sign(
    input: {
      readonly organizationId: string;
      readonly uploadId: string;
      readonly contentType: string;
      readonly sizeBytes: number;
      readonly expiresAt: Date;
      readonly now: Date;
    },
    signal?: AbortSignal,
  ): Promise<ImportSourceCapability>;

  /**
   * Opens the stored file, first copying a verified staged transfer once to an immutable key so
   * that every read returns the same bytes.
   */
  open(
    input: {
      readonly organizationId: string;
      readonly uploadId: string;
      readonly contentType: string;
      readonly sizeBytes: number;
    },
    signal: AbortSignal,
  ): Promise<ImportSourceOpening>;

  /** Erases the staged and stored objects of a source for good; an absent object is erased. */
  erase(
    input: { readonly organizationId: string; readonly uploadId: string },
    signal: AbortSignal,
  ): Promise<void>;
  // #endregion
}
