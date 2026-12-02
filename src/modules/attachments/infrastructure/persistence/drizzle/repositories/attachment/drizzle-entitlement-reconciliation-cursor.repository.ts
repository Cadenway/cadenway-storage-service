import type { SystemTransactionRunner } from '@cadenway/nest-common/database';
import { and, eq, gt, isNull, lte, or, sql } from 'drizzle-orm';
import { z } from 'zod';

import type { EntitlementReconciliationLease } from '../../../../../application/models/billing/entitlement-reconciliation-lease.model.js';
import type { EntitlementReconciliationState } from '../../../../../application/models/billing/entitlement-reconciliation-state.model.js';
import type { EntitlementReconciliationCursor } from '../../../../../application/ports/outbound/persistence/attachment/entitlement-reconciliation-cursor.port.js';
import { storageEntitlementReconciliationCursors } from '../../schemas/attachment/storage-entitlement-reconciliation-cursors.schema.js';

const SCOPE = 'billing';

/** The stored retries, read back strictly: anything else restarts the retries empty. */
const storedRetries = z.array(
  z.object({ organizationId: z.uuid(), runsLeft: z.number().int().min(1) }).strict(),
);

/**
 * `EntitlementReconciliationCursor` on its singleton row, with the claim of
 * `attachment_reconciliation_cursors`: an `insert … on conflict do update` that takes the row only
 * when no live lease holds it, a new `uuidv7()` lease each time, and writes that change the row only
 * under that lease while it is live (compare-and-set). The lease lasts `leaseSeconds`, at least the
 * job's expiry, so a worker that stops without releasing it leaves the state to the next one after
 * it. Short system transactions, never held across a call to Billing.
 */
export class DrizzleEntitlementReconciliationCursor implements EntitlementReconciliationCursor {
  // #region Constructor
  /** Binds the service's system transaction runner and the lease duration. */
  public constructor(
    private readonly system: SystemTransactionRunner,
    private readonly leaseSeconds: number = 300,
  ) {}
  // #endregion

  // #region Methods
  /** Claims the state when no live lease holds it. */
  public acquire(): Promise<EntitlementReconciliationLease | null> {
    return this.system.run(async ({ db }) => {
      const cursor = storageEntitlementReconciliationCursors;
      const lease = {
        leaseId: sql`uuidv7()`,
        leasedUntil: sql`clock_timestamp() + make_interval(secs => ${this.leaseSeconds})`,
      };
      const [claim] = await db
        .insert(cursor)
        .values({ scope: SCOPE, ...lease })
        .onConflictDoUpdate({
          target: cursor.scope,
          set: lease,
          setWhere: or(isNull(cursor.leasedUntil), lte(cursor.leasedUntil, sql`clock_timestamp()`)),
        })
        .returning({
          id: cursor.leaseId,
          after: cursor.afterOrganizationId,
          retries: cursor.retries,
        });
      if (!claim?.id) return null;
      const retries = storedRetries.safeParse(claim.retries);
      return {
        id: claim.id,
        state: { after: claim.after, retries: retries.success ? retries.data : [] },
      };
    });
  }

  /** Saves the state while the lease is live. */
  public advance(leaseId: string, state: EntitlementReconciliationState): Promise<boolean> {
    return this.system.run(async ({ db }) => {
      const cursor = storageEntitlementReconciliationCursors;
      const updated = await db
        .update(cursor)
        .set({
          afterOrganizationId: state.after,
          retries: sql`${JSON.stringify(state.retries)}::jsonb`,
        })
        .where(
          and(
            eq(cursor.scope, SCOPE),
            eq(cursor.leaseId, leaseId),
            gt(cursor.leasedUntil, sql`clock_timestamp()`),
          ),
        )
        .returning({ scope: cursor.scope });
      return updated.length > 0;
    });
  }

  /**
   * Gives the lease up, if it is still this one, and saves the state only while it is live: a worker
   * whose lease expired never writes progress, which the next worker may already have moved.
   */
  public async release(leaseId: string, state: EntitlementReconciliationState): Promise<void> {
    await this.system.run(async ({ db }) => {
      const cursor = storageEntitlementReconciliationCursors;
      // Liveness is read once, in the locked row of the statement, for both progress fields.
      await db.execute(sql`
        with held as (
          select ${cursor.scope} as scope, ${cursor.leasedUntil} > clock_timestamp() as live
            from ${cursor}
           where ${cursor.scope} = ${SCOPE} and ${cursor.leaseId} = ${leaseId}::uuid
             for update
        )
        update ${cursor}
           set after_organization_id =
                 case when held.live then ${state.after}::uuid else ${cursor.afterOrganizationId} end,
               retries =
                 case when held.live then ${JSON.stringify(state.retries)}::jsonb else ${cursor.retries} end,
               lease_id = null,
               leased_until = null
          from held
         where ${cursor.scope} = held.scope`);
    });
  }
  // #endregion
}
