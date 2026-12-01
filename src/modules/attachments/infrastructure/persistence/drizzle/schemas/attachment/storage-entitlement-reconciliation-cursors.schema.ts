import { SYSTEM_ACCESS_SETTING } from '@cadenway/nest-common/database';
import { sql } from 'drizzle-orm';
import { check, jsonb, pgPolicy, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

const systemOnly = sql.raw(`current_setting('${SYSTEM_ACCESS_SETTING}', true) = 'on'`);

/**
 * The state of the byte entitlement reconciliation with Billing, one row, and the exclusive lease
 * of the worker running it, as `attachment_reconciliation_cursors` keeps the inventory position:
 * `after_organization_id` the last organization the cursor finished with, `retries` the failed
 * organizations to retry first (`[{ "organizationId", "runsLeft" }]`, at most 100). Read and written
 * in system transactions only.
 */
export const storageEntitlementReconciliationCursors = pgTable(
  'storage_entitlement_reconciliation_cursors',
  {
    scope: text('scope').primaryKey(),
    afterOrganizationId: uuid('after_organization_id'),
    retries: jsonb('retries')
      .notNull()
      .default(sql`'[]'::jsonb`),
    leaseId: uuid('lease_id'),
    leasedUntil: timestamp('leased_until', { withTimezone: true, precision: 3 }),
  },
  (table) => [
    check('storage_entitlement_reconciliation_scope_check', sql`${table.scope} = 'billing'`),
    check(
      'storage_entitlement_reconciliation_retries_check',
      sql`jsonb_typeof(${table.retries}) = 'array' and jsonb_array_length(${table.retries}) <= 100`,
    ),
    check(
      'storage_entitlement_reconciliation_lease_check',
      sql`(${table.leaseId} is null) = (${table.leasedUntil} is null)`,
    ),
    pgPolicy('storage_entitlement_reconciliation_system_access', {
      for: 'all',
      using: systemOnly,
      withCheck: systemOnly,
    }),
  ],
);
