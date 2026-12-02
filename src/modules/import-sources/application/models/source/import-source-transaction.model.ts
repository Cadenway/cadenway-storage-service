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

  /**
   * Claims the single promotion of the locked source before any copy, unless another one holds a
   * live lease. An expired lease is taken over: its promotion has surely ended.
   *
   * @returns The owner token, or 
ull while another promotion holds the lease.
   */
  claimPromotion(uploadId: string): Promise<string | null>;

  /**
   * Publishes the stored copy of the locked source and ends the promotion of 	oken.
   *
   * @returns False when 	oken no longer owns the promotion.
   */
  completePromotion(source: ImportSource, token: string, storedEtag: string): Promise<boolean>;

  /** Ends the promotion of 	oken once its outcome is known; another owner's is left alone. */
  releasePromotion(uploadId: string, token: string): Promise<void>;

  /**
   * Fences the organization deleted for good: no source can be signed any more, every source is
   * deleted with its cleanup due at once, and the erasure of its import objects is scheduled after
   * raseAfter. Holds the fence exclusively until the transaction ends; an existing fence is kept.
   */
  fenceOrganization(now: Date, eraseAfter: Date): Promise<void>;

  /** Whether a promotion of the organization holds a live lease and may still write its copy. */
  promotionInFlight(): Promise<boolean>;

  /**
   * Forgets at most `limit` sources of the organization whose objects were erased.
   *
   * @returns How many were forgotten.
   */
  forgetOrganizationSources(limit: number): Promise<number>;
  // #endregion
}
