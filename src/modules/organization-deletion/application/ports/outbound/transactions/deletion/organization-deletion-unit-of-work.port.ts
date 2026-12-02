import type { OrganizationDeletionTransaction } from '../../../../models/deletion/organization-deletion-transaction.model.js';

/** Opens, or joins, the tenant transaction of the organization of the context. */
export interface OrganizationDeletionUnitOfWork {
  // #region Methods
  /** Runs the work in one tenant transaction of the organization. */
  run<T>(
    organizationId: string,
    work: (store: OrganizationDeletionTransaction) => Promise<T>,
  ): Promise<T>;
  // #endregion
}
