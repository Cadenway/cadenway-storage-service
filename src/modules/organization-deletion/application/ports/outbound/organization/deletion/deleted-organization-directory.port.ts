import type { DeletedOrganizationPage } from '../../../../models/deletion/deleted-organization-page.model.js';

/** The organizations deleted for good, as organization-service exports them. */
export interface DeletedOrganizationDirectory {
  // #region Methods
  /** Reads the page after `cursor`, outside any transaction; throws when it confirms nothing. */
  list(cursor: string | null, signal: AbortSignal): Promise<DeletedOrganizationPage>;
  // #endregion
}
