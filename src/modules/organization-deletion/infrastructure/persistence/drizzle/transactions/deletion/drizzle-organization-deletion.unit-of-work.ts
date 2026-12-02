import type { TenantTransactionRunner } from '@cadenway/nest-common/database';

import type { OrganizationDeletionTransaction } from '../../../../../application/models/deletion/organization-deletion-transaction.model.js';
import type { OrganizationDeletionUnitOfWork } from '../../../../../application/ports/outbound/transactions/deletion/organization-deletion-unit-of-work.port.js';
import { DrizzleOrganizationDeletionTransaction } from '../../repositories/deletion/drizzle-organization-deletion-transaction.repository.js';

/** Opens, or joins, the tenant transaction of the organization of the context. */
export class DrizzleOrganizationDeletionUnitOfWork implements OrganizationDeletionUnitOfWork {
  // #region Constructor
  /** Binds the tenant runner shared with the other modules, whose fences join its transaction. */
  public constructor(private readonly tenant: TenantTransactionRunner) {}
  // #endregion

  // #region Methods
  /** Runs the work in one tenant transaction. */
  public run<T>(
    organizationId: string,
    work: (store: OrganizationDeletionTransaction) => Promise<T>,
  ): Promise<T> {
    return this.tenant.run((scope) =>
      work(new DrizzleOrganizationDeletionTransaction(scope, organizationId)),
    );
  }
  // #endregion
}
