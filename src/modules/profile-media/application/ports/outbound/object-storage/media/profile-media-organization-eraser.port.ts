import type { ProfileMediaLedgerObject } from '../../../../models/media/profile-media-ledger-object.model.js';

/** Erases the logo objects of an organization deleted for good, outside any transaction. */
export interface ProfileMediaOrganizationEraser {
  // #region Methods
  /**
   * Erases the logo object and its restore proof whatever their retention: every version and
   * delete marker on version-aware storage, the current objects otherwise. A missing object is
   * erased.
   */
  eraseLogoObject(
    organizationId: string,
    object: ProfileMediaLedgerObject,
    signal: AbortSignal,
  ): Promise<void>;
  // #endregion
}
