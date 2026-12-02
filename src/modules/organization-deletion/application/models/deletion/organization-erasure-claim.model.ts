import type { OrganizationErasurePhase } from './organization-erasure-phase.model.js';

/** A deleted organization whose erasure this worker leases. */
export interface OrganizationErasureClaim {
  // #region Properties
  /** The organization to erase. */
  readonly organizationId: string;

  /** The lease the progress is saved under. */
  readonly leaseId: string;

  /** The step to resume. */
  readonly phase: OrganizationErasurePhase;
  // #endregion
}
