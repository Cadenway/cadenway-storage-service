import type { ImportSource } from '../../../domain/aggregates/source/import-source.aggregate.js';
import type { ImportSourceCapability } from './import-source-capability.model.js';
import type { ImportSourceEntry } from './import-source-entry.model.js';

/** Repository bound to one tenant transaction of the source's organization. */
export interface ImportSourceTransaction {
  // #region Methods
  /** Reads the organization's source without locking it. */
  find(uploadId: string): Promise<ImportSourceEntry | null>;

  /** Reads and locks the organization's source until the transaction ends. */
  lock(uploadId: string): Promise<ImportSourceEntry | null>;

  /** Returns the authenticated original signed response of a signed source. */
  readCapability(source: ImportSource): Promise<ImportSourceCapability>;

  /**
   * Holds the organization's import fence in shared mode until the transaction ends.
   *
   * @returns Whether the organization was deleted for good.
   */
  isOrganizationFenced(): Promise<boolean>;

  /**
   * Inserts a new source with its encrypted signed response.
   *
   * @returns False when another transaction inserted a source or a tombstone first.
   */
  insert(source: ImportSource, capability: ImportSourceCapability): Promise<boolean>;

  /**
   * Inserts the tombstone of an upload id deleted before any signing.
   *
   * @returns False when another transaction inserted a source or a tombstone first.
   */
  insertTombstone(tombstone: ImportSource): Promise<boolean>;

  /** Saves the status and cleanup time of a locked source. */
  save(source: ImportSource): Promise<void>;

  /** Records, before any copy, that a promotion of the locked source may be in flight. */
  beginPromotion(uploadId: string): Promise<void>;

  /** Publishes the stored copy of the locked source and ends its promotion. */
  completePromotion(source: ImportSource, storedEtag: string): Promise<void>;

  /** Ends a promotion that definitely published nothing. */
  abandonPromotion(uploadId: string): Promise<void>;

  /**
   * Fences the organization deleted for good: no source can be signed any more, and every source
   * is deleted with its cleanup due at once. Holds the fence exclusively until the transaction
   * ends.
   */
  fenceOrganization(now: Date): Promise<void>;

  /** Whether a promotion of the organization may still be writing its copy. */
  promotionInFlight(): Promise<boolean>;

  /**
   * Forgets at most `limit` sources of the organization whose objects were erased.
   *
   * @returns How many were forgotten.
   */
  forgetOrganizationSources(limit: number): Promise<number>;
  // #endregion
}
