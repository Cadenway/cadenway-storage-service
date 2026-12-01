import type { SystemTransactionRunner } from '@cadenway/nest-common/database';
import { asc, gt } from 'drizzle-orm';

import type { StorageEntitlementDirectory } from '../../../../../application/ports/outbound/persistence/attachment/storage-entitlement-directory.port.js';
import { storageByteEntitlements } from '../../schemas/attachment/storage-byte-entitlements.schema.js';

/**
 * Pages the organizations with a byte entitlement projection in short read-only system
 * transactions, on the primary key of `storage_byte_entitlements`.
 */
export class DrizzleStorageEntitlementDirectory implements StorageEntitlementDirectory {
  // #region Constructor
  /** Binds the service's system transaction runner. */
  public constructor(private readonly system: SystemTransactionRunner) {}
  // #endregion

  // #region Methods
  /** Reads one page of organization ids after `after`, in ascending order. */
  public listProjectedOrganizations(
    after: string | null,
    limit: number,
  ): Promise<readonly string[]> {
    const { organizationId } = storageByteEntitlements;
    return this.system.run(
      async ({ db }) => {
        const rows = await db
          .select({ organizationId })
          .from(storageByteEntitlements)
          .where(after === null ? undefined : gt(organizationId, after))
          .orderBy(asc(organizationId))
          .limit(limit);
        return rows.map((row) => row.organizationId);
      },
      { readOnly: true },
    );
  }
  // #endregion
}
