import type { TenantTransactionRunner, TransactionScope } from '@cadenway/nest-common/database';
import { sql } from 'drizzle-orm';

import type { ProfileMediaLedgerObject } from '../../../../../application/models/media/profile-media-ledger-object.model.js';
import type { ProfileMediaOrganizationErasure } from '../../../../../application/ports/outbound/persistence/media/profile-media-organization-erasure.port.js';
import {
  profileMediaObjects,
  profileMediaOwners,
  profileMediaReceipts,
  profileMediaUploads,
} from '../../schemas/media/profile-media.schema.js';

/**
 * The logo records of a deleted organization through the tenant runner of the organization of the
 * context. Every statement names the `organization-logo` owner of that organization; the owner row
 * itself is never deleted.
 */
export class DrizzleProfileMediaOrganizationErasure implements ProfileMediaOrganizationErasure {
  // #region Constructor
  /** Binds the tenant runner. */
  public constructor(private readonly tenant: TenantTransactionRunner) {}
  // #endregion

  // #region Methods
  /** Whether the logo owner carries the deletion fence. */
  public isDeleted(organizationId: string): Promise<boolean> {
    return this.inTenant(
      organizationId,
      async (scope, id) => {
        const result = await scope.db.execute<{ deleted: boolean }>(sql`
          select deleted from ${profileMediaOwners}
          where owner_kind = 'organization-logo' and owner_id = ${id}::uuid
            and organization_id = ${id}::uuid`);
        return result.rows[0]?.deleted === true;
      },
      true,
    );
  }

  /** Reads a page of ledger objects in key order. */
  public listObjects(
    organizationId: string,
    limit: number,
  ): Promise<readonly ProfileMediaLedgerObject[]> {
    return this.inTenant(
      organizationId,
      async (scope, id) => {
        const result = await scope.db.execute<{ uploadId: string; objectId: string }>(sql`
          select upload_id::text as "uploadId", object_id::text as "objectId"
          from ${profileMediaObjects}
          where organization_id = ${id}::uuid and owner_kind = 'organization-logo'
            and owner_id = ${id}::uuid
          order by upload_id, object_id
          limit ${limit}`);
        return result.rows;
      },
      true,
    );
  }

  /** Deletes the ledger objects whose bytes are erased. */
  public async deleteObjects(
    organizationId: string,
    objects: readonly ProfileMediaLedgerObject[],
  ): Promise<void> {
    if (objects.length === 0) return;
    await this.inTenant(organizationId, async (scope, id) => {
      const keys = sql.join(
        objects.map(({ uploadId, objectId }) => sql`(${uploadId}::uuid, ${objectId}::uuid)`),
        sql`, `,
      );
      await scope.db.execute(sql`
        delete from ${profileMediaObjects}
        where organization_id = ${id}::uuid and owner_kind = 'organization-logo'
          and owner_id = ${id}::uuid and (upload_id, object_id) in (${keys})`);
    });
  }

  /** Deletes a page of receipts, then of uploads without a ledger object left. */
  public deleteReservations(organizationId: string, limit: number): Promise<number> {
    return this.inTenant(organizationId, async (scope, id) => {
      for (const table of [profileMediaReceipts, profileMediaUploads]) {
        const result = await scope.db.execute(sql`
          delete from ${table} where ctid = any(array(
            select ctid from ${table}
            where organization_id = ${id}::uuid and owner_kind = 'organization-logo'
              and owner_id = ${id}::uuid
              and not exists (
                select from ${profileMediaObjects} as object
                where object.owner_kind = 'organization-logo' and object.owner_id = ${id}::uuid
                  and object.upload_id = ${table}.upload_id
              )
            limit ${limit}
          ))`);
        const deleted = result.rowCount ?? 0;
        if (deleted > 0) return deleted;
      }
      return 0;
    });
  }

  private inTenant<T>(
    organizationId: string,
    work: (scope: TransactionScope, id: string) => Promise<T>,
    readOnly = false,
  ): Promise<T> {
    const id = organizationId.toLowerCase();
    return this.tenant.run(
      (scope) => {
        if (scope.kind !== 'tenant' || scope.organizationId?.toLowerCase() !== id) {
          throw new Error('The erasure of an organization logo requires its tenant scope.');
        }
        return work(scope, id);
      },
      { readOnly },
    );
  }
  // #endregion
}
