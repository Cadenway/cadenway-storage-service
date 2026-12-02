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
 * Temporary files uploaded for an import, one row per task-service upload id of an organization:
 * a signed source with its encrypted original response, or the tombstone of an upload id deleted
 * before any signing (no declaration, `deleted`). The first signing and a deletion contend on its
 * primary key. `promotion_token` and `promotion_started_at` hold the single owner of a promotion,
 * which may be copying the stored object until its lease has passed. Written in the tenant transaction of the organization; the cleanup job claims due rows
 * in system transactions and deletes them once their objects are erased. No quota or Billing usage
 * reads it.
 */
export const importSources = pgTable(
  'import_sources',
  {
    organizationId: uuid('organization_id').notNull(),
    uploadId: uuid('upload_id').notNull(),
    status: text('status').notNull(),
    uploaderUserId: uuid('uploader_user_id'),
    fileName: text('file_name'),
    contentType: text('content_type'),
    sizeBytes: integer('size_bytes'),
    expiresAt: instant('expires_at'),
    transferExpiresAt: instant('transfer_expires_at'),
    keyId: text('key_id'),
    nonce: bytea('nonce'),
    ciphertext: bytea('ciphertext'),
    authTag: bytea('auth_tag'),
    storedEtag: text('stored_etag'),
    promotionToken: uuid('promotion_token'),
    promotionStartedAt: instant('promotion_started_at'),
    cleanupAfter: instant('cleanup_after').notNull(),
    createdAt: instant('created_at').notNull().defaultNow(),
    updatedAt: instant('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'import_sources_pkey', columns: [t.organizationId, t.uploadId] }),
    index('import_sources_cleanup_idx').on(t.cleanupAfter, t.organizationId, t.uploadId),
    index('import_sources_promotion_idx')
      .on(t.organizationId, t.promotionStartedAt)
      .where(sql`${t.promotionStartedAt} is not null`),
    check('import_sources_status_check', sql`${t.status} in ('pending', 'stored', 'deleted')`),
    check(
      'import_sources_declaration_check',
      sql`num_nonnulls(${t.uploaderUserId}, ${t.fileName}, ${t.contentType}, ${t.sizeBytes}, ${t.expiresAt}, ${t.transferExpiresAt}, ${t.keyId}, ${t.nonce}, ${t.ciphertext}, ${t.authTag}) in (0, 10) and (${t.status} = 'deleted' or ${t.uploaderUserId} is not null)`,
    ),
    check(
      'import_sources_file_check',
      sql`${t.contentType} in ('application/json', 'text/csv') and ${t.sizeBytes} between 1 and 20971520 and length(${t.fileName}) between 1 and 1024 and ${t.transferExpiresAt} <= ${t.expiresAt}`,
    ),
    check(
      'import_sources_sealed_check',
      sql`octet_length(${t.nonce}) = 12 and octet_length(${t.authTag}) = 16`,
    ),
    check(
      'import_sources_promotion_check',
      sql`(${t.promotionToken} is null) = (${t.promotionStartedAt} is null)`,
    ),
    check(
      'import_sources_stored_check',
      sql`(${t.status} <> 'stored' or ${t.storedEtag} is not null) and (${t.storedEtag} is null or ${t.uploaderUserId} is not null)`,
    ),
    organizationPolicy('import_sources_organization_isolation'),
  ],
);

/**
 * Organizations deleted for good: no import source is signed in them any more, and their import
 * objects are erased once `erase_after` has passed (`erased_at` then set). Written in the tenant
 * transaction that records the deletion, or by the start-up reconciliation of the deletions recorded
 * before; the cleanup job leases due rows in system transactions. Never removed.
 */
export const importSourceOrganizationFences = pgTable(
  'import_source_organization_fences',
  {
    organizationId: uuid('organization_id').notNull(),
    fencedAt: instant('fenced_at').notNull().defaultNow(),
    eraseAfter: instant('erase_after').notNull(),
    erasedAt: instant('erased_at'),
    leasedUntil: instant('leased_until'),
  },
  (t) => [
    primaryKey({ name: 'import_source_organization_fences_pkey', columns: [t.organizationId] }),
    index('import_source_organization_fences_due_idx')
      .on(sql`coalesce(${t.leasedUntil}, ${t.eraseAfter})`, t.organizationId)
      .where(sql`${t.erasedAt} is null`),
    organizationPolicy('import_source_organization_fences_organization_isolation'),
  ],
);
