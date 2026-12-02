import type { ImportSource } from '../../../domain/aggregates/source/import-source.aggregate.js';
import type { ImportSourceCapability } from './import-source-capability.model.js';

/** Repository bound to one tenant transaction of the source's organization. */
export interface ImportSourceTransaction {
  // #region Methods
  /** Reads the organization's source without locking it. */
  find(uploadId: string): Promise<ImportSource | null>;

  /** Reads and locks the organization's source until the transaction ends. */
  lock(uploadId: string): Promise<ImportSource | null>;

  /** Returns the authenticated original signed response of a locked source. */
  readCapability(source: ImportSource): Promise<ImportSourceCapability>;

  /**
   * Inserts a new source with its encrypted signed response.
   *
   * @returns False when another transaction inserted the same source first.
   */
  insert(source: ImportSource, capability: ImportSourceCapability): Promise<boolean>;

  /** Saves the status and cleanup time of a locked source. */
  save(source: ImportSource): Promise<void>;
  // #endregion
}
