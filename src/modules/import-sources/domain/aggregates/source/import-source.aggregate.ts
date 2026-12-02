import { ImportSourceError } from '../../errors/source/import-source.error.js';
import {
  IMPORT_SOURCE_ERASURE_HEADROOM_MS,
  IMPORT_SOURCE_RESERVATION_HORIZON_MS,
  IMPORT_SOURCE_RETENTION_MS,
  IMPORT_SOURCE_TRANSFER_SETTLE_MS,
  IMPORT_SOURCE_TRANSFER_WINDOW_MS,
  requireImportSourceDeclaration,
} from '../../policies/source/import-source-file.policy.js';
import type { ImportSourceDeclaration } from '../../value-objects/source/import-source-declaration.value-object.js';
import type { ImportSourceFile } from '../../value-objects/source/import-source-file.value-object.js';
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

function checkedFile(file: ImportSourceFile): ImportSourceFile {
  requireImportSourceDeclaration(file);
  const transferExpiresAt = new Date(instant(file.transferExpiresAt));
  const expiresAt = new Date(instant(file.expiresAt));
  if (transferExpiresAt > expiresAt) throw new ImportSourceError('invalid-state');
  return {
    uploaderUserId: checkedIdentity(file.uploaderUserId),
    fileName: file.fileName,
    contentType: file.contentType,
    sizeBytes: file.sizeBytes,
    expiresAt,
    transferExpiresAt,
  };
}

/** End of reads: the retention ends 48 hours after the transfer, minus the erasure headroom. */
function readableUntil(file: ImportSourceFile): number {
  return (
    instant(file.transferExpiresAt) + IMPORT_SOURCE_RETENTION_MS - IMPORT_SOURCE_ERASURE_HEADROOM_MS
  );
}

/**
 * Owns one temporary import file, per the import sources of `openapi/internal/storage-service.yaml`:
 * bound to its organization, uploader and declaration, readable until task-service deletes it or
 * its retention ends, and erased at the latest 48 hours after its transfer expired. It is never an
 * attachment and never counts toward a quota. Deleting an upload id that was never signed leaves a
 * tombstone that refuses any later signing of it.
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

  /** The declared file, or `null` for a tombstone. */
  public get file(): ImportSourceFile | null {
    return this.snapshot.file;
  }

  /** Whether the verified copy is published. */
  public get stored(): boolean {
    return this.state.status === 'stored';
  }
  // #endregion

  // #region Methods
  /**
   * Checks a first declaration before its transfer is signed: the reservation must not have
   * expired, and must expire within the hour, as task-service's five-minute reservations do.
   *
   * @throws {ImportSourceError} `upload-expired`, `invalid-state` or a declaration refusal.
   */
  public static requireSignable(input: ImportSourceDeclaration, now: Date): void {
    const declaration = checkedDeclaration(input);
    const remaining = instant(declaration.expiresAt) - instant(now);
    if (remaining <= 0) throw new ImportSourceError('upload-expired');
    if (remaining > IMPORT_SOURCE_RESERVATION_HORIZON_MS) {
      throw new ImportSourceError('invalid-state');
    }
  }

  /**
   * Records a source whose transfer was signed until `transferExpiresAt`: never after the
   * reservation's expiry, at most five minutes after `now`. Its erasure is due one hour before the
   * end of its 48-hour retention.
   */
  public static reserve(
    input: ImportSourceDeclaration,
    transferExpiresAt: Date,
    now: Date,
  ): ImportSource {
    ImportSource.requireSignable(input, now);
    const { organizationId, uploadId, ...declaration } = checkedDeclaration(input);
    const transferExpiry = instant(transferExpiresAt);
    if (
      transferExpiry <= instant(now) ||
      transferExpiry > instant(declaration.expiresAt) ||
      transferExpiry > instant(now) + IMPORT_SOURCE_TRANSFER_WINDOW_MS
    ) {
      throw new ImportSourceError('invalid-state');
    }
    const file: ImportSourceFile = { ...declaration, transferExpiresAt: new Date(transferExpiry) };
    return new ImportSource({
      organizationId,
      uploadId,
      status: 'pending',
      file,
      cleanupAfter: new Date(readableUntil(file)),
    });
  }

  /**
   * Fences an upload id deleted before any signing, for the whole retention: far beyond any
   * reservation deadline a first signing accepts.
   */
  public static tombstone(organizationId: string, uploadId: string, now: Date): ImportSource {
    return new ImportSource({
      organizationId: checkedIdentity(organizationId),
      uploadId: checkedIdentity(uploadId),
      status: 'deleted',
      file: null,
      cleanupAfter: new Date(instant(now) + IMPORT_SOURCE_RETENTION_MS),
    });
  }

  /** Restores a persisted source after validating every field. */
  public static restore(snapshot: ImportSourceSnapshot): ImportSource {
    const status: string = snapshot.status;
    if (status !== 'pending' && status !== 'stored' && status !== 'deleted') {
      throw new ImportSourceError('invalid-state');
    }
    if (snapshot.file === null && status !== 'deleted')
      throw new ImportSourceError('invalid-state');
    return new ImportSource({
      organizationId: checkedIdentity(snapshot.organizationId),
      uploadId: checkedIdentity(snapshot.uploadId),
      status: snapshot.status,
      file: snapshot.file === null ? null : checkedFile(snapshot.file),
      cleanupAfter: new Date(instant(snapshot.cleanupAfter)),
    });
  }

  /**
   * Requires a repeat of the original declaration by the same uploader, so that the original
   * signed response can be returned with its original expiry.
   *
   * @throws {ImportSourceError} `upload-expired` for a tombstone or a deleted source, `key-reused`
   * for another declaration or uploader.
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
    const { file } = state;
    if (file === null) throw new ImportSourceError('upload-expired');
    if (
      declaration.uploaderUserId !== file.uploaderUserId ||
      declaration.fileName !== file.fileName ||
      declaration.contentType !== file.contentType ||
      declaration.sizeBytes !== file.sizeBytes ||
      instant(declaration.expiresAt) !== instant(file.expiresAt)
    ) {
      throw new ImportSourceError('key-reused');
    }
    if (state.status === 'deleted') throw new ImportSourceError('upload-expired');
  }

  /**
   * Allows task-service to read a source until it is deleted or its retention ends, one hour
   * before the 48 hours so that no read overlaps its erasure.
   *
   * @returns The declared file.
   * @throws {ImportSourceError} `not-found` once deleted or expired.
   */
  public requireReadable(now: Date): ImportSourceFile {
    const { status, file } = this.state;
    if (status === 'deleted' || file === null || instant(now) >= readableUntil(file)) {
      throw new ImportSourceError('not-found');
    }
    return { ...file };
  }

  /**
   * Publishes the verified copy; a deleted source is no longer readable.
   *
   * @throws {ImportSourceError} `not-found` once deleted.
   */
  public store(): ImportSource {
    if (this.state.status === 'deleted') throw new ImportSourceError('not-found');
    return this.state.status === 'stored'
      ? this
      : new ImportSource({ ...this.state, status: 'stored' });
  }

  /**
   * Fences the source: reads and signings refuse it from now on. The cleanup is due as soon as no
   * transfer can still write it, so that a write arriving after the first erasure is erased again.
   */
  public delete(now: Date): ImportSource {
    const { status, file } = this.state;
    if (status === 'deleted' || file === null) return this;
    const settled = instant(file.transferExpiresAt) + IMPORT_SOURCE_TRANSFER_SETTLE_MS;
    return new ImportSource({
      ...this.state,
      status: 'deleted',
      cleanupAfter: new Date(Math.max(instant(now), settled)),
    });
  }
  // #endregion
}
