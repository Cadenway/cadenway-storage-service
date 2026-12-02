import { organizationPolicy } from '@cadenway/nest-common/database';
import { sql } from 'drizzle-orm';
import {
  check,
  customType,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });
const instant = (name: string) => timestamp(name, { withTimezone: true, precision: 3 });

/**
 * Temporary files uploaded for an import, one row per task-service upload id of an organization,
 * with the encrypted original signed response. Written in the tenant transaction of the
 * organization; the cleanup job claims due rows in system transactions and deletes them once their
 * objects are erased. Never joined with attachments: no quota or Billing usage reads it.
 */
export const importSources = pgTable(
  'import_sources',
  {
    organizationId: uuid('organization_id').notNull(),
    uploadId: uuid('upload_id').notNull(),
    uploaderUserId: uuid('uploader_user_id').notNull(),
    fileName: text('file_name').notNull(),
    contentType: text('content_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    expiresAt: instant('expires_at').notNull(),
    transferExpiresAt: instant('transfer_expires_at').notNull(),
    status: text('status').notNull(),
    cleanupAfter: instant('cleanup_after').notNull(),
    keyId: text('key_id').notNull(),
    nonce: bytea('nonce').notNull(),
    ciphertext: bytea('ciphertext').notNull(),
    authTag: bytea('auth_tag').notNull(),
    createdAt: instant('created_at').notNull().defaultNow(),
    updatedAt: instant('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'import_sources_pkey', columns: [t.organizationId, t.uploadId] }),
    index('import_sources_cleanup_idx').on(t.cleanupAfter, t.organizationId, t.uploadId),
    check('import_sources_status_check', sql`${t.status} in ('pending', 'deleted')`),
    check(
      'import_sources_declaration_check',
      sql`${t.contentType} in ('application/json', 'text/csv') and ${t.sizeBytes} between 1 and 20971520 and length(${t.fileName}) between 1 and 1024`,
    ),
    check('import_sources_transfer_check', sql`${t.transferExpiresAt} <= ${t.expiresAt}`),
    check(
      'import_sources_sealed_check',
      sql`octet_length(${t.nonce}) = 12 and octet_length(${t.authTag}) = 16`,
    ),
    organizationPolicy('import_sources_organization_isolation'),
  ],
);
