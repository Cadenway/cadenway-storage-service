import { organizationPolicy } from '@cadenway/nest-common/database';
import { pgTable, primaryKey, timestamp, uuid } from 'drizzle-orm/pg-core';

/**
 * Permanent fence of an organization deleted for good (`organization.deleted.v1`). Every tenant
 * transaction of the module refuses an organization that has one, so no upload, completion,
 * verification, decision, purge or entitlement can recreate its rows after the erasure. Never
 * removed.
 */
export const attachmentOrganizationTombstones = pgTable(
  'attachment_organization_tombstones',
  {
    organizationId: uuid('organization_id').notNull(),
    fencedAt: timestamp('fenced_at', { withTimezone: true, precision: 3 }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({
      name: 'attachment_organization_tombstones_pkey',
      columns: [table.organizationId],
    }),
    organizationPolicy('attachment_organization_tombstones_organization_isolation'),
  ],
);
