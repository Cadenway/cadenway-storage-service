import type { OrganizationErasureClaim } from '../../../../models/deletion/organization-erasure-claim.model.js';
import type { OrganizationErasurePhase } from '../../../../models/deletion/organization-erasure-phase.model.js';

/** Leases the deleted organizations whose erasure is due, in system transactions. */
export interface OrganizationErasureQueue {
  // #region Methods
  /** Leases the next due organization nobody holds, or returns `null`. */
  claimNext(): Promise<OrganizationErasureClaim | null>;

  /** Saves the step to resume and extends the lease; `false` when the lease was lost. */
  advance(claim: OrganizationErasureClaim, phase: OrganizationErasurePhase): Promise<boolean>;

  /** Marks the erasure complete; `false` when the lease was lost. */
  finish(claim: OrganizationErasureClaim): Promise<boolean>;

  /**
   * Gives the organization back behind every other due one, after a backoff when its step failed.
   */
  release(claim: OrganizationErasureClaim, backoff: boolean): Promise<void>;
  // #endregion
}
