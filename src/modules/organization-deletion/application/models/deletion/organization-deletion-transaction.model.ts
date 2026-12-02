import type { OrganizationDeletion } from '../../../domain/aggregates/deletion/organization-deletion.aggregate.js';

/** Deletion state operations of one organization, in its tenant transaction. */
export interface OrganizationDeletionTransaction {
  // #region Methods
  /** Serializes the transitions of the organization, then reads its state, `null` when none. */
  lock(): Promise<OrganizationDeletion | null>;

  /** Persists the state; a newly deleted one becomes due for erasure at its `eraseAfter`. */
  save(deletion: OrganizationDeletion): Promise<void>;
  // #endregion
}
