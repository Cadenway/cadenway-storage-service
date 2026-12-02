import { ImportSourceError } from '../../errors/source/import-source.error.js';
import {
  IMPORT_SOURCE_RETENTION_MS,
  IMPORT_SOURCE_TRANSFER_SETTLE_MS,
  IMPORT_SOURCE_TRANSFER_WINDOW_MS,
  requireImportSourceDeclaration,
} from '../../policies/source/import-source-file.policy.js';
import type { ImportSourceDeclaration } from '../../value-objects/source/import-source-declaration.value-object.js';
import type { ImportSourceSnapshot } from '../../value-objects/source/import-source-snapshot.value-object.js';

const identity = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

function instant(date: Date): number {
  const milliseconds = date.getTime();
  if (!Number.isFinite(milliseconds)) throw new ImportSourceError('invalid-state');
  return milliseconds;
}

function checkedIdentity(value: string): string {
  const canonical = value.toLowerCase();
  if (!identity.test(canonical)) throw new ImportSourceError('invalid-state');
  return canonical;
}

function checkedDeclaration(input: ImportSourceDeclaration): ImportSourceDeclaration {
  requireImportSourceDeclaration(input);
  return {
    organizationId: checkedIdentity(input.organizationId),
    uploadId: checkedIdentity(input.uploadId),
    uploaderUserId: checkedIdentity(input.uploaderUserId),
    fileName: input.fileName,
    contentType: input.contentType,
    sizeBytes: input.sizeBytes,
    expiresAt: new Date(instant(input.expiresAt)),
  };
}

/**
 * Owns one temporary import file, per the import sources of `openapi/internal/storage-service.yaml`:
 * bound to its organization, uploader and declaration, readable until task-service deletes it, and
 * erased at the latest 48 hours after its transfer expired. It is never an attachment and never
 * counts toward a quota.
 */
export class ImportSource {
  // #region Constructor
  /** Retains a validated snapshot that only this aggregate owns. */
  private constructor(private readonly state: ImportSourceSnapshot) {}
  // #endregion

  // #region Properties
  /** Returns a detached snapshot for persistence. */
  public get snapshot(): ImportSourceSnapshot {
    return ImportSource.restore(this.state).state;
  }
  // #endregion

  // #region Methods
  /**
   * Checks a first declaration before its transfer is signed.
   *
   * @throws {ImportSourceError} `upload-expired` once the reservation expired, or a declaration
   * refusal.
   */
  public static requireSignable(input: ImportSourceDeclaration, now: Date): void {
    const declaration = checkedDeclaration(input);
    if (instant(now) >= instant(declaration.expiresAt)) {
      throw new ImportSourceError('upload-expired');
    }
  }

  /**
   * Records a source whose transfer was signed until `transferExpiresAt`: never after the
   * reservation's expiry, at most five minutes after `now`. The cleanup is due 48 hours later.
   */
  public static reserve(
    input: ImportSourceDeclaration,
    transferExpiresAt: Date,
    now: Date,
  ): ImportSource {
    ImportSource.requireSignable(input, now);
    const declaration = checkedDeclaration(input);
    const transferExpiry = instant(transferExpiresAt);
    if (
      transferExpiry <= instant(now) ||
      transferExpiry > instant(declaration.expiresAt) ||
      transferExpiry > instant(now) + IMPORT_SOURCE_TRANSFER_WINDOW_MS
    ) {
      throw new ImportSourceError('invalid-state');
    }
    return new ImportSource({
      ...declaration,
      status: 'pending',
      transferExpiresAt: new Date(transferExpiry),
      cleanupAfter: new Date(transferExpiry + IMPORT_SOURCE_RETENTION_MS),
    });
  }

  /** Restores a persisted source after validating every field. */
  public static restore(snapshot: ImportSourceSnapshot): ImportSource {
    const declaration = checkedDeclaration(snapshot);
    const status: string = snapshot.status;
    if (status !== 'pending' && status !== 'deleted') throw new ImportSourceError('invalid-state');
    return new ImportSource({
      ...declaration,
      status: snapshot.status,
      transferExpiresAt: new Date(instant(snapshot.transferExpiresAt)),
      cleanupAfter: new Date(instant(snapshot.cleanupAfter)),
    });
  }

  /**
   * Requires a repeat of the original declaration by the same uploader, so that the original
   * signed response can be returned with its original expiry.
   *
   * @throws {ImportSourceError} `key-reused` for another declaration or uploader, `upload-expired`
   * once the source was deleted.
   */
  public assertReplay(input: ImportSourceDeclaration): void {
    const declaration = checkedDeclaration(input);
    const { state } = this;
    if (
      declaration.organizationId !== state.organizationId ||
      declaration.uploadId !== state.uploadId
    ) {
      throw new ImportSourceError('invalid-state');
    }
    if (
      declaration.uploaderUserId !== state.uploaderUserId ||
      declaration.fileName !== state.fileName ||
      declaration.contentType !== state.contentType ||
      declaration.sizeBytes !== state.sizeBytes ||
      instant(declaration.expiresAt) !== instant(state.expiresAt)
    ) {
      throw new ImportSourceError('key-reused');
    }
    if (state.status === 'deleted') throw new ImportSourceError('upload-expired');
  }

  /**
   * Allows task-service to read a source until it is deleted.
   *
   * @throws {ImportSourceError} `not-found` once deleted.
   */
  public requireReadable(): void {
    if (this.state.status === 'deleted') throw new ImportSourceError('not-found');
  }

  /**
   * Fences the source: reads and signings refuse it from now on. The cleanup is due as soon as no
   * transfer can still write it, so that a write arriving after this erasure is erased again.
   */
  public delete(now: Date): ImportSource {
    if (this.state.status === 'deleted') return this;
    const settled = instant(this.state.transferExpiresAt) + IMPORT_SOURCE_TRANSFER_SETTLE_MS;
    return new ImportSource({
      ...this.state,
      status: 'deleted',
      cleanupAfter: new Date(Math.max(instant(now), settled)),
    });
  }
  // #endregion
}
