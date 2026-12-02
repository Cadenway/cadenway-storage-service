import type { ImportSourceTransaction } from '../../../../models/source/import-source-transaction.model.js';

export { ImportSourceUnavailable } from '../../../../models/source/import-source-unavailable.model.js';

/** Opens or joins the tenant transaction of the verified request organization. */
export interface ImportSourceUnitOfWork {
  // #region Methods
  /**
   * Runs the work in the transaction of `organizationId`, which must be the organization of the
   * verified request context.
   */
  run<T>(organizationId: string, work: (store: ImportSourceTransaction) => Promise<T>): Promise<T>;
  // #endregion
}
