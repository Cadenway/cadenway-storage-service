import type { ProfileMediaLedgerObject } from '../../../../models/media/profile-media-ledger-object.model.js';

/**
 * The logo records of an organization deleted for good, each method in the tenant transaction of
 * the organization of the context. The owner row stays, as the fence of the organization.
 */
export interface ProfileMediaOrganizationErasure {
  // #region Methods
  /** Whether the logo owner of the organization carries the deletion fence. */
  isDeleted(organizationId: string): Promise<boolean>;

  /** Reads at most `limit` ledger objects of the organization's logo uploads, whatever their state. */
  listObjects(organizationId: string, limit: number): Promise<readonly ProfileMediaLedgerObject[]>;

  /** Deletes those ledger objects once their bytes are erased. */
  deleteObjects(
    organizationId: string,
    objects: readonly ProfileMediaLedgerObject[],
  ): Promise<void>;

  /**
   * Deletes at most `limit` receipts, then uploads, of the organization's logo; called once no
   * ledger object is left.
   *
   * @returns The rows deleted, 0 once nothing is left.
   */
  deleteReservations(organizationId: string, limit: number): Promise<number>;
  // #endregion
}
