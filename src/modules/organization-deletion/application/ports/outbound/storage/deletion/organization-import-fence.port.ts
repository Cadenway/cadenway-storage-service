/**
 * Fences the import sources of an organization deleted for good, in its tenant context: no import
 * file is signed in it any more and its import objects are erased. Idempotent.
 */
export interface OrganizationImportFence {
  // #region Methods
  /** Fences the import sources of the organization. */
  fence(organizationId: string): Promise<void>;
  // #endregion
}
