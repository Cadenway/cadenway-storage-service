import { organizationPolicy, SYSTEM_ACCESS_SETTING } from '@cadenway/nest-common/database';
import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  index,
  jsonb,
  pgPolicy,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

const instant = (name: string) => timestamp(name, { withTimezone: true, precision: 3 });
const systemOnly = sql.raw(`current_setting('${SYSTEM_ACCESS_SETTING}', true) = 'on'`);

/**
 * Deletion state of each organization Storage heard of, ordered by `deletionSequence`, and, once
 * deleted for good, its permanent tombstone with the progress of its erasure. Written in the tenant
 * transaction of the organization; the erasure worker leases due rows in system transactions.
 * Never removed.
 */
export const organizationDeletions = pgTable(
  'organization_deletions',
  {
    organizationId: uuid('organization_id').notNull(),
    status: text('status').notNull(),
    deletionSequence: bigint('deletion_sequence', { mode: 'number' }).notNull(),
    deletedAt: instant('deleted_at'),
    eraseAfter: instant('erase_after'),
    erasurePhase: text('erasure_phase'),
    erasedAt: instant('erased_at'),
    leaseId: uuid('lease_id'),
    leasedUntil: instant('leased_until'),
  },
  (table) => [
    primaryKey({ name: 'organization_deletions_pkey', columns: [table.organizationId] }),
    // The claim order of the erasure: the end of the last turn, or the delay before the first one.
    index('organization_deletions_due_idx')
      .on(sql`coalesce(${table.leasedUntil}, ${table.eraseAfter})`, table.organizationId)
      .where(sql`${table.status} = 'deleted' and ${table.erasedAt} is null`),
    check(
      'organization_deletions_status_check',
      sql`${table.status} in ('scheduled', 'cancelled', 'deleted')`,
    ),
    check(
      'organization_deletions_sequence_check',
      sql`${table.deletionSequence} between 0 and 9007199254740991 and (${table.deletionSequence} > 0 or ${table.status} = 'deleted')`,
    ),
    check(
      'organization_deletions_tombstone_check',
      sql`(${table.status} = 'deleted') = (${table.deletedAt} is not null and ${table.eraseAfter} is not null and ${table.erasurePhase} is not null)`,
    ),
    check(
      'organization_deletions_phase_check',
      sql`${table.erasurePhase} in ('attachment-objects', 'intake-objects', 'logos', 'attachment-records', 'done') and (${table.erasurePhase} = 'done') = (${table.erasedAt} is not null)`,
    ),
    check(
      'organization_deletions_lease_check',
      sql`${table.leaseId} is null or ${table.leasedUntil} is not null`,
    ),
    organizationPolicy('organization_deletions_organization_isolation'),
  ],
);

/**
 * Position of the recovery of missed deletions in organization-service's export of the deleted
 * organizations, one row, the full scan in progress and the last completed one, the tombstones whose
 * application failed (`[{ "organizationId", "deletedAt" }]`, at most 100), and the exclusive lease of
 * the worker running it. Read and written in
 * system transactions only.
 */
export const organizationDeletionCursors = pgTable(
  'organization_deletion_cursors',
  {
    scope: text('scope').primaryKey(),
    cursor: text('cursor'),
    fullScanStartedAt: instant('full_scan_started_at'),
    lastFullScanAt: instant('last_full_scan_at'),
    retries: jsonb('retries')
      .notNull()
      .default(sql`'[]'::jsonb`),
    leaseId: uuid('lease_id'),
    leasedUntil: instant('leased_until'),
  },
  (table) => [
    check('organization_deletion_cursors_scope_check', sql`${table.scope} = 'recovery'`),
    check(
      'organization_deletion_cursors_retries_check',
      sql`jsonb_typeof(${table.retries}) = 'array' and jsonb_array_length(${table.retries}) <= 100`,
    ),
    check(
      'organization_deletion_cursors_cursor_check',
      sql`${table.cursor} is null or length(${table.cursor}) between 1 and 1024`,
    ),
    check(
      'organization_deletion_cursors_lease_check',
      sql`(${table.leaseId} is null) = (${table.leasedUntil} is null)`,
    ),
    pgPolicy('organization_deletion_cursors_system_access', {
      for: 'all',
      using: systemOnly,
      withCheck: systemOnly,
    }),
  ],
);
