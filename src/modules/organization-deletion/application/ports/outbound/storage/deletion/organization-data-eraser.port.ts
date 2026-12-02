import type { OrganizationErasurePhase } from '../../../../models/deletion/organization-erasure-phase.model.js';

/** Erases the data of a fenced organization in the other modules, one bounded step at a time. */
export interface OrganizationDataEraser {
  // #region Methods
  /**
   * Advances one idempotent step of the phase, in the tenant context of the organization.
   *
   * @returns Whether the phase has nothing left.
   */
  erase(
    organizationId: string,
    phase: OrganizationErasurePhase,
    signal: AbortSignal,
  ): Promise<boolean>;
  // #endregion
}
