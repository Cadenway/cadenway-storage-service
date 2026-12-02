import type { SystemTransactionRunner } from '@cadenway/nest-common/database';
import { and, eq, gt, isNull, lte, or, sql } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';

import { z } from 'zod';

import type { RecoveryLease } from '../../../../../application/models/deletion/recovery-lease.model.js';
import type { RecoveryRetry } from '../../../../../application/models/deletion/recovery-retry.model.js';
import type { RecoveryCursor } from '../../../../../application/ports/outbound/persistence/deletion/recovery-cursor.port.js';
import { organizationDeletionCursors } from '../../schemas/deletion/organization-deletions.schema.js';

/** Lease of the recovery cursor; each saved page extends it. */
const LEASE = sql.raw(`interval '5 minutes'`);

/** The kept tombstones as stored, refusing a shape this service never writes. */
const storedRetry = z.object({ organizationId: z.uuid(), deletedAt: z.iso.datetime() });

/** Reads the stored tombstones to try again. */
function storedRetries(value: unknown): readonly RecoveryRetry[] {
  return z
    .array(storedRetry)
    .max(100)
    .parse(value)
    .map(({ organizationId, deletedAt }) => ({ organizationId, deletedAt: new Date(deletedAt) }));
}

/**
 * The single recovery cursor in system transactions: a run claims it with
 * `insert … on conflict do update` only when no live lease holds it, saves it by compare-and-set on
 * its lease, and releases it at the end.
 */
export class DrizzleRecoveryCursor implements RecoveryCursor {
  // #region Constructor
  /** Binds the system runner. */
  public constructor(private readonly system: SystemTransactionRunner) {}
  // #endregion

  // #region Methods
  /** Leases the cursor unless a live lease holds it. */
  public acquire(): Promise<RecoveryLease | null> {
    return this.system.run(async ({ db }) => {
      const table = organizationDeletionCursors;
      const lease = { leaseId: sql`uuidv7()`, leasedUntil: sql`clock_timestamp() + ${LEASE}` };
      const [row] = await db
        .insert(table)
        .values({ scope: 'recovery', ...lease })
        .onConflictDoUpdate({
          target: table.scope,
          set: lease,
          setWhere: or(isNull(table.leasedUntil), lte(table.leasedUntil, sql`clock_timestamp()`)),
        })
        .returning({
          id: table.leaseId,
          cursor: table.cursor,
          fullScanStartedAt: table.fullScanStartedAt,
          lastFullScanAt: table.lastFullScanAt,
          retries: table.retries,
        });
      return row?.id
        ? {
            id: row.id,
            cursor: row.cursor,
            fullScanStartedAt: row.fullScanStartedAt,
            lastFullScanAt: row.lastFullScanAt,
            retries: storedRetries(row.retries),
          }
        : null;
    });
  }

  /** Saves the position and the tombstones to try again while the lease is live. */
  public save(
    leaseId: string,
    cursor: string | null,
    retries: readonly RecoveryRetry[],
  ): Promise<boolean> {
    return this.write(leaseId, {
      cursor,
      retries: retries.map(({ organizationId, deletedAt }) => ({
        organizationId,
        deletedAt: deletedAt.toISOString(),
      })),
    });
  }

  /** Moves back to the first page and records the start of the full scan. */
  public startFullScan(leaseId: string, startedAt: Date): Promise<boolean> {
    return this.write(leaseId, { cursor: null, fullScanStartedAt: startedAt });
  }

  /** Records the full scan in progress as the last completed one. */
  public completeFullScan(leaseId: string): Promise<boolean> {
    const table = organizationDeletionCursors;
    return this.write(leaseId, {
      lastFullScanAt: sql`${table.fullScanStartedAt}`,
      fullScanStartedAt: null,
    });
  }

  /** Ends the lease, keeping the saved position. */
  public async release(leaseId: string): Promise<void> {
    await this.system.run(async ({ db }) => {
      const table = organizationDeletionCursors;
      await db
        .update(table)
        .set({ leaseId: null, leasedUntil: null })
        .where(and(eq(table.scope, 'recovery'), eq(table.leaseId, leaseId)));
    });
  }

  private write(
    leaseId: string,
    values: PgUpdateSetSource<typeof organizationDeletionCursors>,
  ): Promise<boolean> {
    return this.system.run(async ({ db }) => {
      const table = organizationDeletionCursors;
      const saved = await db
        .update(table)
        .set({ ...values, leasedUntil: sql`clock_timestamp() + ${LEASE}` })
        .where(
          and(
            eq(table.scope, 'recovery'),
            eq(table.leaseId, leaseId),
            gt(table.leasedUntil, sql`clock_timestamp()`),
          ),
        )
        .returning({ scope: table.scope });
      return saved.length === 1;
    });
  }
  // #endregion
}
