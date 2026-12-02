import type { TransactionScope } from '@cadenway/nest-common/database';
import { and, eq, type SQL } from 'drizzle-orm';

import type { ImportSourceCapability } from '../../../../../application/models/source/import-source-capability.model.js';
import type { ImportSourceTransaction } from '../../../../../application/models/source/import-source-transaction.model.js';
import { ImportSourceUnavailable } from '../../../../../application/ports/outbound/transactions/source/import-source-unit-of-work.port.js';
import { ImportSource } from '../../../../../domain/aggregates/source/import-source.aggregate.js';
import type { ImportSourceSnapshot } from '../../../../../domain/value-objects/source/import-source-snapshot.value-object.js';
import type { AesImportSourceReceiptCipher } from '../../../../adapters/crypto/aes-import-source-receipt-cipher.adapter.js';
import { importSources } from '../../schemas/source/import-sources.schema.js';

type Row = typeof importSources.$inferSelect;

/** Binds a receipt to everything a replay must repeat. */
function receiptBinding(source: ImportSourceSnapshot): string {
  return JSON.stringify([
    source.organizationId,
    source.uploadId,
    source.uploaderUserId,
    source.fileName,
    source.contentType,
    source.sizeBytes,
    source.expiresAt.toISOString(),
  ]);
}

function restore(row: Row): ImportSource {
  if (row.status !== 'pending' && row.status !== 'deleted') throw new ImportSourceUnavailable();
  return ImportSource.restore({
    organizationId: row.organizationId,
    uploadId: row.uploadId,
    uploaderUserId: row.uploaderUserId,
    fileName: row.fileName,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    expiresAt: row.expiresAt,
    transferExpiresAt: row.transferExpiresAt,
    status: row.status,
    cleanupAfter: row.cleanupAfter,
  });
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
  public async find(uploadId: string): Promise<ImportSource | null> {
    const [row] = await this.scope.db
      .select()
      .from(importSources)
      .where(this.matches(uploadId))
      .limit(1);
    return row === undefined ? null : restore(row);
  }

  /** Reads and locks the source until the transaction ends. */
  public async lock(uploadId: string): Promise<ImportSource | null> {
    const [row] = await this.scope.db
      .select()
      .from(importSources)
      .where(this.matches(uploadId))
      .limit(1)
      .for('update');
    return row === undefined ? null : restore(row);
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
    if (row === undefined) throw new ImportSourceUnavailable();
    return cipher.open(row, receiptBinding(snapshot));
  }

  /** Inserts the source and its sealed response unless a concurrent insert won. */
  public async insert(source: ImportSource, capability: ImportSourceCapability): Promise<boolean> {
    const snapshot = source.snapshot;
    this.requireOwnOrganization(snapshot.organizationId);
    const sealed = this.requireCipher().seal(capability, receiptBinding(snapshot));
    const inserted = await this.scope.db
      .insert(importSources)
      .values({
        organizationId: snapshot.organizationId,
        uploadId: snapshot.uploadId,
        uploaderUserId: snapshot.uploaderUserId,
        fileName: snapshot.fileName,
        contentType: snapshot.contentType,
        sizeBytes: snapshot.sizeBytes,
        expiresAt: snapshot.expiresAt,
        transferExpiresAt: snapshot.transferExpiresAt,
        status: snapshot.status,
        cleanupAfter: snapshot.cleanupAfter,
        ...sealed,
      })
      .onConflictDoNothing()
      .returning({ uploadId: importSources.uploadId });
    return inserted.length === 1;
  }

  /** Saves the status and cleanup time of the locked source. */
  public async save(source: ImportSource): Promise<void> {
    const snapshot = source.snapshot;
    this.requireOwnOrganization(snapshot.organizationId);
    const updated = await this.scope.db
      .update(importSources)
      .set({ status: snapshot.status, cleanupAfter: snapshot.cleanupAfter, updatedAt: new Date() })
      .where(this.matches(snapshot.uploadId))
      .returning({ uploadId: importSources.uploadId });
    if (updated.length !== 1) throw new ImportSourceUnavailable();
  }

  private matches(uploadId: string): SQL | undefined {
    return and(
      eq(importSources.organizationId, this.organizationId),
      eq(importSources.uploadId, uploadId.toLowerCase()),
    );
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
