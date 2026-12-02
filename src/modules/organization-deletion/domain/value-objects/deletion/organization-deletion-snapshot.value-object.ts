import type { OrganizationDeletionStatus } from './organization-deletion-status.value-object.js';

/** Persisted deletion state of one organization. */
export interface OrganizationDeletionSnapshot {
  // #region Properties
  /** The organization, a lowercase UUID. */
  readonly organizationId: string;

  /** Current state; `deleted` is final. */
  readonly status: OrganizationDeletionStatus;

  /** Highest `deletionSequence` applied, 0 when the deletion was only discovered without one. */
  readonly deletionSequence: number;

  /** When the final deletion committed; set only when `deleted`. */
  readonly deletedAt: Date | null;

  /** Earliest start of the erasure; set only when `deleted`. */
  readonly eraseAfter: Date | null;
  // #endregion
}
