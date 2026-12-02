import type { ImportSourceCapability } from '../../../../models/source/import-source-capability.model.js';
import type { ImportSourceContent } from '../../../../models/source/import-source-content.model.js';
import type { ImportSourcePromotion } from '../../../../models/source/import-source-promotion.model.js';

export { ImportSourceUnavailable } from '../../../../models/source/import-source-unavailable.model.js';

/** Declared file of one source, the target of every object operation. */
interface ImportSourceObject {
  // #region Properties
  /** Organization and upload id that select the keys. */
  readonly organizationId: string;
  readonly uploadId: string;

  /** Declared media type and exact length. */
  readonly contentType: string;
  readonly sizeBytes: number;
  // #endregion
}

/**
 * Objects of the import sources, under a prefix of their own outside attachments and profile
 * media. Failures reject with `ImportSourceUnavailable`.
 */
export interface ImportSourceObjects {
  // #region Methods
  /**
   * Verifies once per process, before any transfer is signed, that the credentials can erase what
   * a transfer writes: read the bucket's versioning and, on a versioned bucket, list the versions
   * under the import prefix. A failure is not cached, so a fixed permission is picked up.
   */
  verifyErasureAccess(signal?: AbortSignal): Promise<void>;

  /**
   * Signs one multipart transfer to the source's staging key with the declared media type and
   * exactly the declared length. Signing is local: it sends no request to object storage.
   *
   * @returns A capability that expires at `expiresAt`, at most five minutes after `now`.
   */
  sign(
    input: ImportSourceObject & { readonly expiresAt: Date; readonly now: Date },
    signal?: AbortSignal,
  ): Promise<ImportSourceCapability>;

  /**
   * Checks the staged object's length, media type and first bytes, then copies exactly that
   * version once to the write-once stored key, within one minute of object storage work. A copy already there was made the same way and
   * wins. A rejected staged object publishes nothing, so a corrected transfer can still pass.
   */
  promote(input: ImportSourceObject, signal: AbortSignal): Promise<ImportSourcePromotion>;

  /** Streams the stored copy of the given entity tag. */
  open(
    input: ImportSourceObject & { readonly etag: string },
    signal: AbortSignal,
  ): Promise<ImportSourceContent>;

  /** Erases the staged and stored objects of a source for good; an absent object is erased. */
  erase(
    input: { readonly organizationId: string; readonly uploadId: string },
    signal: AbortSignal,
  ): Promise<void>;

  /**
   * Erases one bounded page of every import object of a deleted organization, every version
   * included.
   *
   * @returns Whether nothing was left.
   */
  eraseOrganization(organizationId: string, signal: AbortSignal): Promise<boolean>;
  // #endregion
}
