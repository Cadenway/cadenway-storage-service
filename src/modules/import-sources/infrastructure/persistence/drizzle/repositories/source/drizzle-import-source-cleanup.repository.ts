import type { SystemTransactionRunner } from '@cadenway/nest-common/database';
import { and, eq, sql } from 'drizzle-orm';

import type { ImportSourceCleanupLease } from '../../../../../application/models/source/import-source-cleanup-lease.model.js';
import type { ImportSourceCleanup } from '../../../../../application/ports/outbound/persistence/source/import-source-cleanup.port.js';
import { IMPORT_SOURCE_PROMOTION_LEASE_MS } from '../../../../../domain/policies/source/import-source-file.policy.js';
import { importSources } from '../../schemas/source/import-sources.schema.js';

/** No promotion, or one whose lease has passed: no copy of it can still land. */
const promotionSettled = sql`(${importSources.promotionToken} is null or ${importSources.promotionStartedAt} <= statement_timestamp() - make_interval(secs => ${IMPORT_SOURCE_PROMOTION_LEASE_MS / 1_000}))`;

/**
 * Claims and forgets due sources of every organization in system transactions, by their
 * organization and upload id explicitly. The due time is the lease: a claim pushes it ahead, and a
 * source is forgotten only if nothing moved it since. A source whose promotion holds a live lease, or
 * that a promotion claimed since, is neither claimed nor forgotten: an ambiguous promotion blocks it
 * until its lease has passed, when it has surely ended, and the erasure then covers both keys.
 */
export class DrizzleImportSourceCleanup implements ImportSourceCleanup {
  // #region Constructor
  /** Binds the system transaction runner. */
  public constructor(private readonly system: SystemTransactionRunner) {}
  // #endregion

  // #region Methods
  /** Claims a bounded page of due sources, skipping rows another worker holds. */
  public async claim(limit: number, leaseMs: number): Promise<readonly ImportSourceCleanupLease[]> {
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      !Number.isSafeInteger(leaseMs) ||
      leaseMs < 1
    ) {
      throw new RangeError('Invalid cleanup bounds.');
    }
    return this.system.run(async ({ db }) => {
      const { rows } = await db.execute<{
        organization_id: string;
        upload_id: string;
        cleanup_after: string;
      }>(sql`
        with due as (
          select organization_id, upload_id from ${importSources}
          where cleanup_after <= statement_timestamp() and ${promotionSettled}
          order by cleanup_after, organization_id, upload_id
          limit ${limit}
          for update skip locked
        )
        update ${importSources} as source
        set cleanup_after = date_trunc('milliseconds', statement_timestamp())
              + make_interval(secs => ${leaseMs / 1000}),
            updated_at = statement_timestamp()
        from due
        where source.organization_id = due.organization_id and source.upload_id = due.upload_id
        returning source.organization_id, source.upload_id,
                  to_char(source.cleanup_after at time zone 'UTC',
                          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as cleanup_after
      `);
      return rows.map((row) => ({
        organizationId: row.organization_id,
        uploadId: row.upload_id,
        leasedUntil: new Date(row.cleanup_after),
      }));
    });
  }

  /** Deletes the source if it still carries the claimed due time. */
  public async forget(lease: ImportSourceCleanupLease): Promise<boolean> {
    return this.system.run(async ({ db }) => {
      const deleted = await db
        .delete(importSources)
        .where(
          and(
            eq(importSources.organizationId, lease.organizationId),
            eq(importSources.uploadId, lease.uploadId),
            eq(importSources.cleanupAfter, lease.leasedUntil),
            promotionSettled,
          ),
        )
        .returning({ uploadId: importSources.uploadId });
      return deleted.length === 1;
    });
  }
  // #endregion
}
