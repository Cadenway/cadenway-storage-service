import type { TransactionScope } from '@cadenway/nest-common/database';
import { and, eq, inArray, isNotNull, ne, sql, type SQL } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';

import type { ImportSourceCapability } from '../../../../../application/models/source/import-source-capability.model.js';
import type { ImportSourceEntry } from '../../../../../application/models/source/import-source-entry.model.js';
import type { ImportSourceTransaction } from '../../../../../application/models/source/import-source-transaction.model.js';
import { ImportSourceUnavailable } from '../../../../../application/ports/outbound/transactions/source/import-source-unit-of-work.port.js';
import { ImportSource } from '../../../../../domain/aggregates/source/import-source.aggregate.js';
import {
  IMPORT_SOURCE_PROMOTION_SETTLE_MS,
  IMPORT_SOURCE_TRANSFER_SETTLE_MS,
} from '../../../../../domain/policies/source/import-source-file.policy.js';
import type { ImportSourceSnapshot } from '../../../../../domain/value-objects/source/import-source-snapshot.value-object.js';
import type { AesImportSourceReceiptCipher } from '../../../../adapters/crypto/aes-import-source-receipt-cipher.adapter.js';
import {
  importSourceOrganizationFences,
  importSources,
} from '../../schemas/source/import-sources.schema.js';

type Row = typeof importSources.$inferSelect;

/** Binds a receipt to everything a replay must repeat. */
function receiptBinding(source: ImportSourceSnapshot): string {
  const { file } = source;
  if (file === null) throw new ImportSourceUnavailable();
  return JSON.stringify([
    source.organizationId,
    source.uploadId,
    file.uploaderUserId,
    file.fileName,
    file.contentType,
    file.sizeBytes,
    file.expiresAt.toISOString(),
  ]);
}

function entry(row: Row): ImportSourceEntry {
  if (row.status !== 'pending' && row.status !== 'stored' && row.status !== 'deleted') {
    throw new ImportSourceUnavailable();
  }
  const { uploaderUserId, fileName, contentType, sizeBytes, expiresAt, transferExpiresAt } = row;
  const file =
    uploaderUserId !== null &&
    fileName !== null &&
    contentType !== null &&
    sizeBytes !== null &&
    expiresAt !== null &&
    transferExpiresAt !== null
      ? { uploaderUserId, fileName, contentType, sizeBytes, expiresAt, transferExpiresAt }
      : null;
  const source = ImportSource.restore({
    organizationId: row.organizationId,
    uploadId: row.uploadId,
    status: row.status,
    file,
    cleanupAfter: row.cleanupAfter,
  });
  return { source, storedEtag: row.storedEtag };
}

/**
 * Reads and writes the sources of the transaction's organization only: every query filters on the
 * organization of the tenant scope, and row-level security enforces it again.
 */
export class DrizzleImportSourceTransaction implements ImportSourceTransaction {
  // #region Properties
  /** Organization of the tenant transaction. */
  private readonly organizationId: string;
  // #endregion

  // #region Constructor
  /** Requires a tenant scope; a missing cipher means object storage is not configured. */
  public constructor(
    private readonly scope: TransactionScope,
    private readonly cipher: AesImportSourceReceiptCipher | null,
  ) {
    if (scope.kind !== 'tenant' || scope.organizationId === null) {
      throw new ImportSourceUnavailable();
    }
    this.organizationId = scope.organizationId.toLowerCase();
  }
  // #endregion

  // #region Methods
  /** Reads the source without locking it. */
  public async find(uploadId: string): Promise<ImportSourceEntry | null> {
    const [row] = await this.scope.db
      .select()
      .from(importSources)
      .where(this.matches(uploadId))
      .limit(1);
    return row === undefined ? null : entry(row);
  }

  /** Reads and locks the source until the transaction ends. */
  public async lock(uploadId: string): Promise<ImportSourceEntry | null> {
    const [row] = await this.scope.db
      .select()
      .from(importSources)
      .where(this.matches(uploadId))
      .limit(1)
      .for('update');
    return row === undefined ? null : entry(row);
  }

  /** Decrypts the original response for the same declaration. */
  public async readCapability(source: ImportSource): Promise<ImportSourceCapability> {
    const snapshot = source.snapshot;
    const cipher = this.requireCipher();
    const [row] = await this.scope.db
      .select({
        keyId: importSources.keyId,
        nonce: importSources.nonce,
        ciphertext: importSources.ciphertext,
        authTag: importSources.authTag,
      })
      .from(importSources)
      .where(this.matches(snapshot.uploadId))
      .limit(1);
    if (
      row?.keyId == null ||
      row.nonce === null ||
      row.ciphertext === null ||
      row.authTag === null
    ) {
      throw new ImportSourceUnavailable();
    }
    return cipher.open(
      { keyId: row.keyId, nonce: row.nonce, ciphertext: row.ciphertext, authTag: row.authTag },
      receiptBinding(snapshot),
    );
  }

  /** Takes the organization's import fence in shared mode and reads it. */
  public async isOrganizationFenced(): Promise<boolean> {
    await this.scope.db.execute(
      sql`select pg_advisory_xact_lock_shared(hashtextextended(${this.fenceKey()}, 0))`,
    );
    const [row] = await this.scope.db
      .select({ organizationId: importSourceOrganizationFences.organizationId })
      .from(importSourceOrganizationFences)
      .where(eq(importSourceOrganizationFences.organizationId, this.organizationId))
      .limit(1);
    return row !== undefined;
  }

  /** Inserts the source and its sealed response unless a concurrent insert won. */
  public async insert(source: ImportSource, capability: ImportSourceCapability): Promise<boolean> {
    const snapshot = source.snapshot;
    const { file } = snapshot;
    if (file === null) throw new ImportSourceUnavailable();
    this.requireOwnOrganization(snapshot.organizationId);
    const sealed = this.requireCipher().seal(capability, receiptBinding(snapshot));
    const inserted = await this.scope.db
      .insert(importSources)
      .values({
        organizationId: snapshot.organizationId,
        uploadId: snapshot.uploadId,
        status: snapshot.status,
        ...file,
        ...sealed,
        cleanupAfter: snapshot.cleanupAfter,
      })
      .onConflictDoNothing()
      .returning({ uploadId: importSources.uploadId });
    return inserted.length === 1;
  }

  /** Inserts the tombstone unless a concurrent insert won. */
  public async insertTombstone(tombstone: ImportSource): Promise<boolean> {
    const snapshot = tombstone.snapshot;
    if (snapshot.file !== null || snapshot.status !== 'deleted') {
      throw new ImportSourceUnavailable();
    }
    this.requireOwnOrganization(snapshot.organizationId);
    const inserted = await this.scope.db
      .insert(importSources)
      .values({
        organizationId: snapshot.organizationId,
        uploadId: snapshot.uploadId,
        status: snapshot.status,
        cleanupAfter: snapshot.cleanupAfter,
      })
      .onConflictDoNothing()
      .returning({ uploadId: importSources.uploadId });
    return inserted.length === 1;
  }

  /** Saves the status and cleanup time of the locked source. */
  public async save(source: ImportSource): Promise<void> {
    const snapshot = source.snapshot;
    this.requireOwnOrganization(snapshot.organizationId);
    await this.update(snapshot.uploadId, {
      status: snapshot.status,
      cleanupAfter: snapshot.cleanupAfter,
    });
  }

  /** Records the start of a promotion; a concurrent one refreshes it. */
  public async beginPromotion(uploadId: string): Promise<void> {
    await this.update(uploadId, { promotionStartedAt: sql`statement_timestamp()` });
  }

  /** Publishes the stored copy and ends the promotion. */
  public async completePromotion(source: ImportSource, storedEtag: string): Promise<void> {
    const snapshot = source.snapshot;
    this.requireOwnOrganization(snapshot.organizationId);
    if (snapshot.status !== 'stored' || storedEtag === '') throw new ImportSourceUnavailable();
    await this.update(snapshot.uploadId, {
      status: snapshot.status,
      storedEtag,
      promotionStartedAt: null,
    });
  }

  /** Ends a promotion that published nothing. */
  public async abandonPromotion(uploadId: string): Promise<void> {
    await this.update(uploadId, { promotionStartedAt: null });
  }

  /** Fences the organization exclusively and deletes all its sources. */
  public async fenceOrganization(now: Date): Promise<void> {
    await this.scope.db.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${this.fenceKey()}, 0))`,
    );
    await this.scope.db
      .insert(importSourceOrganizationFences)
      .values({ organizationId: this.organizationId })
      .onConflictDoNothing();
    await this.scope.db
      .update(importSources)
      .set({
        status: 'deleted',
        cleanupAfter: sql`greatest(${now.toISOString()}::timestamptz, coalesce(${importSources.transferExpiresAt} + make_interval(secs => ${IMPORT_SOURCE_TRANSFER_SETTLE_MS / 1_000}), ${importSources.cleanupAfter}))`,
        updatedAt: sql`statement_timestamp()`,
      })
      .where(
        and(
          eq(importSources.organizationId, this.organizationId),
          ne(importSources.status, 'deleted'),
        ),
      );
  }

  /** Whether a promotion of the organization started too recently to have surely ended. */
  public async promotionInFlight(): Promise<boolean> {
    const [row] = await this.scope.db
      .select({ uploadId: importSources.uploadId })
      .from(importSources)
      .where(
        and(
          eq(importSources.organizationId, this.organizationId),
          isNotNull(importSources.promotionStartedAt),
          sql`${importSources.promotionStartedAt} > statement_timestamp() - make_interval(secs => ${IMPORT_SOURCE_PROMOTION_SETTLE_MS / 1_000})`,
        ),
      )
      .limit(1);
    return row !== undefined;
  }

  /** Forgets a bounded batch of the organization's sources. */
  public async forgetOrganizationSources(limit: number): Promise<number> {
    const batch = await this.scope.db
      .select({ uploadId: importSources.uploadId })
      .from(importSources)
      .where(eq(importSources.organizationId, this.organizationId))
      .orderBy(importSources.uploadId)
      .limit(limit)
      .for('update');
    if (batch.length === 0) return 0;
    const deleted = await this.scope.db
      .delete(importSources)
      .where(
        and(
          eq(importSources.organizationId, this.organizationId),
          inArray(
            importSources.uploadId,
            batch.map(({ uploadId }) => uploadId),
          ),
        ),
      )
      .returning({ uploadId: importSources.uploadId });
    return deleted.length;
  }

  private async update(
    uploadId: string,
    values: PgUpdateSetSource<typeof importSources>,
  ): Promise<void> {
    const updated = await this.scope.db
      .update(importSources)
      .set({ ...values, updatedAt: sql`statement_timestamp()` })
      .where(this.matches(uploadId))
      .returning({ uploadId: importSources.uploadId });
    if (updated.length !== 1) throw new ImportSourceUnavailable();
  }

  private matches(uploadId: string): SQL | undefined {
    return and(
      eq(importSources.organizationId, this.organizationId),
      eq(importSources.uploadId, uploadId.toLowerCase()),
    );
  }

  private fenceKey(): string {
    return `import-source-fence:${this.organizationId}`;
  }

  private requireOwnOrganization(organizationId: string): void {
    if (organizationId !== this.organizationId) throw new ImportSourceUnavailable();
  }

  private requireCipher(): AesImportSourceReceiptCipher {
    if (this.cipher === null) throw new ImportSourceUnavailable();
    return this.cipher;
  }
  // #endregion
}
