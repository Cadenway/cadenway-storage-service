import type { SystemTransactionRunner } from '@cadenway/nest-common/database';
import { and, asc, eq, gt } from 'drizzle-orm';

import type { DeletedOrganizationList } from '../../../../../application/ports/outbound/persistence/deletion/deleted-organization-list.port.js';
import { organizationDeletions } from '../../schemas/deletion/organization-deletions.schema.js';

/** Pages through the tombstones of the organizations deleted for good, by primary key. */
export class DrizzleDeletedOrganizationList implements DeletedOrganizationList {
  // #region Constructor
  /** Binds the system runner. */
  public constructor(private readonly system: SystemTransactionRunner) {}
  // #endregion

  // #region Methods
  /** Lists one page of deleted organizations after the given id. */
  public listDeleted(after: string | null, limit: number): Promise<readonly string[]> {
    return this.system.run(async ({ db }) => {
      const rows = await db
        .select({ organizationId: organizationDeletions.organizationId })
        .from(organizationDeletions)
        .where(
          and(
            eq(organizationDeletions.status, 'deleted'),
            after === null ? undefined : gt(organizationDeletions.organizationId, after),
          ),
        )
        .orderBy(asc(organizationDeletions.organizationId))
        .limit(limit);
      return rows.map(({ organizationId }) => organizationId);
    });
  }
  // #endregion
}
