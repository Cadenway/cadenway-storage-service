import type { SystemTransactionRunner } from '@cadenway/nest-common/database';
import { and, eq, isNull, sql } from 'drizzle-orm';

import type { ImportSourceFenceQueue } from '../../../../../application/ports/outbound/persistence/source/import-source-fence-queue.port.js';
import { importSourceOrganizationFences } from '../../schemas/source/import-sources.schema.js';

/**
 * Leases the fenced organizations whose import erasure is due, in short system transactions, on the
 * partial index of the fences not yet erased. A lease is the due time pushed ahead: a worker that
 * stops leaves the organization to the next one once it passes.
 */
export class DrizzleImportSourceFenceQueue implements ImportSourceFenceQueue {
  // #region Constructor
  /** Binds the system transaction runner. */
  public constructor(private readonly system: SystemTransactionRunner) {}
  // #endregion

  // #region Methods
  /** Leases the next due fence nobody holds. */
  public async claim(leaseMs: number): Promise<string | null> {
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new RangeError('Invalid lease.');
    return this.system.run(async ({ db }) => {
      const { rows } = await db.execute<{ organization_id: string }>(sql`
        update ${importSourceOrganizationFences}
        set leased_until = statement_timestamp() + make_interval(secs => ${leaseMs / 1_000})
        where organization_id = (
          select organization_id from ${importSourceOrganizationFences}
          where erased_at is null
            and coalesce(leased_until, erase_after) <= statement_timestamp()
          order by coalesce(leased_until, erase_after), organization_id
          limit 1
          for update skip locked
        )
        returning organization_id::text as organization_id`);
      return rows[0]?.organization_id ?? null;
    });
  }

  /** Marks the erasure complete. */
  public async finish(organizationId: string): Promise<void> {
    await this.system.run(({ db }) =>
      db
        .update(importSourceOrganizationFences)
        .set({ erasedAt: sql`statement_timestamp()`, leasedUntil: null })
        .where(
          and(
            eq(importSourceOrganizationFences.organizationId, organizationId),
            isNull(importSourceOrganizationFences.erasedAt),
          ),
        ),
    );
  }

  /** Makes the fence due again at once. */
  public async release(organizationId: string): Promise<void> {
    await this.system.run(({ db }) =>
      db
        .update(importSourceOrganizationFences)
        .set({ leasedUntil: sql`statement_timestamp()` })
        .where(eq(importSourceOrganizationFences.organizationId, organizationId)),
    );
  }
  // #endregion
}
