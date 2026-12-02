import { ImportSourceError } from '../../errors/source/import-source.error.js';

/** Inclusive size ceiling of an import file: 20 MiB. */
export const MAX_IMPORT_SOURCE_BYTES = 20 * 1024 * 1024;

/** Longest lifetime of a signed transfer, measured from its signing. */
export const IMPORT_SOURCE_TRANSFER_WINDOW_MS = 5 * 60 * 1000;

/**
 * Furthest reservation expiry a first signing accepts. Task-service reserves an upload for five
 * minutes (`reserveImportUploadInternal`); the bound keeps every signing deadline far inside the
 * lifetime of a deletion tombstone.
 */
export const IMPORT_SOURCE_RESERVATION_HORIZON_MS = 60 * 60 * 1000;

/** Latest erasure of a source, measured from the expiry of its signed transfer. */
export const IMPORT_SOURCE_RETENTION_MS = 48 * 60 * 60 * 1000;

/** Reads stop and the erasure is due this long before the end of the retention. */
export const IMPORT_SOURCE_ERASURE_HEADROOM_MS = 60 * 60 * 1000;

/** Leaves time for an interrupted transfer to settle before a deleted source is swept again. */
export const IMPORT_SOURCE_TRANSFER_SETTLE_MS = 15_000;

/**
 * After this long, a promotion that never recorded its outcome has ended one way or the other:
 * each object storage request of a promotion has a 10-second deadline.
 */
export const IMPORT_SOURCE_PROMOTION_SETTLE_MS = 2 * 60 * 1000;

/** Media type and file extension accepted for each kind of import file. */
const extensionByContentType: Readonly<Record<string, string>> = {
  'application/json': '.json',
  'text/csv': '.csv',
};

/** Whether the media type is one Storage accepts for an import file. */
export function isImportSourceContentType(contentType: string): boolean {
  return Object.hasOwn(extensionByContentType, contentType);
}

/**
 * Requires a declaration Storage can sign, per `SignImportSourceTransfer` of
 * `openapi/internal/storage-service.yaml`: an accepted media type paired with its extension
 * (`.json` for `application/json`, `.csv` for `text/csv`, ignoring case and surrounding spaces)
 * and an exact length from 1 byte to 20 MiB.
 *
 * @throws {ImportSourceError} `unsupported-type` or `file-too-large`.
 */
export function requireImportSourceDeclaration(input: {
  readonly fileName: string;
  readonly contentType: string;
  readonly sizeBytes: number;
}): void {
  const extension = extensionByContentType[input.contentType];
  if (extension === undefined || !input.fileName.trim().toLowerCase().endsWith(extension)) {
    throw new ImportSourceError('unsupported-type');
  }
  if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 1) {
    throw new ImportSourceError('invalid-state');
  }
  if (input.sizeBytes > MAX_IMPORT_SOURCE_BYTES) throw new ImportSourceError('file-too-large');
}

/**
 * Whether the first bytes of an import file can start a UTF-8 JSON or CSV text: no NUL byte and
 * no C0 control character other than tab, line feed, form feed and carriage return. The file's
 * encoding, JSON syntax and CSV structure are task-service's to judge (`file-unreadable`).
 */
export function looksLikeImportText(bytes: Uint8Array): boolean {
  for (const byte of bytes) {
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0c && byte !== 0x0d) {
      return false;
    }
    if (byte === 0x7f) return false;
  }
  return true;
}
