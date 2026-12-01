import type { SystemTransactionRunner } from '@cadenway/nest-common/database';
import { sql } from 'drizzle-orm';

import type { StorageEntitlementDirectory } from '../../../../../application/ports/outbound/persistence/attachment/storage-entitlement-directory.port.js';

/** Below every organization id: the start of the first page. */
const BEFORE_FIRST = '00000000-0000-0000-0000-000000000000';

/**
 * Pages the organizations to reconcile in one short read-only system statement: those of
 * `storage_byte_entitlements` and the distinct ones of `attachments` and `intake_attachments`,
 * whose primary keys lead with `organization_id`. Each distinct id is found by a skip scan (a
 * recursive step per organization, one index probe each), so a page reads `limit` probes per table
 * whatever the number of attachments of an organization.
 */
export class DrizzleStorageEntitlementDirectory implements StorageEntitlementDirectory {
  // #region Constructor
  /** Binds the service's system transaction runner. */
  public constructor(private readonly system: SystemTransactionRunner) {}
  // #endregion

  // #region Methods
  /** Reads one page of organization ids after `after`, in ascending order. */
  public listOrganizations(after: string | null, limit: number): Promise<readonly string[]> {
    const from = after ?? BEFORE_FIRST;
    return this.system.run(
      async ({ db }) => {
        const result = await db.execute<{ id: string }>(sql`
          with recursive
            attachment_organizations(id) as (
              (select organization_id from attachments
                where organization_id > ${from}::uuid order by organization_id limit 1)
              union all
              select (select a.organization_id from attachments a
                       where a.organization_id > o.id order by a.organization_id limit 1)
                from attachment_organizations o where o.id is not null
            ),
            intake_organizations(id) as (
              (select organization_id from intake_attachments
                where organization_id > ${from}::uuid order by organization_id limit 1)
              union all
              select (select i.organization_id from intake_attachments i
                       where i.organization_id > o.id order by i.organization_id limit 1)
                from intake_organizations o where o.id is not null
            )
          select id::text as id from (
            (select organization_id as id from storage_byte_entitlements
              where organization_id > ${from}::uuid order by organization_id limit ${limit})
            union
            (select id from attachment_organizations where id is not null limit ${limit})
            union
            (select id from intake_organizations where id is not null limit ${limit})
          ) organizations
          order by id
          limit ${limit}`);
        return result.rows.map((row) => row.id);
      },
      { readOnly: true },
    );
  }
  // #endregion
}
