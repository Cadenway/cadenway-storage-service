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
 * Lease of a promotion's owner. A promotion stops all object storage work within one minute, so
 * once its lease has passed, a promotion that never recorded its outcome has surely ended.
 */
export const IMPORT_SOURCE_PROMOTION_LEASE_MS = 2 * 60 * 1000;

/** Longest object storage work of one promotion, well inside its lease. */
export const IMPORT_SOURCE_PROMOTION_DEADLINE_MS = 60 * 1000;

/**
 * Wait between the fence of an organization deleted for good and the erasure of its import
 * objects: every transfer (five minutes and its settling) and promotion admitted before the fence
 * has ended by then.
 */
export const IMPORT_SOURCE_ORGANIZATION_ERASURE_DELAY_MS = 10 * 60 * 1000;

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

/**
 * Whether the first bytes of an import file fit its declared media type, after an optional UTF-8
 * byte order mark and white space: a JSON file starts with `{` or `[`, a CSV file starts with
 * neither. Only these obvious mismatches are refused; task-service judges the rest.
 */
export function matchesImportMediaType(contentType: string, bytes: Uint8Array): boolean {
  let offset = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  while (offset < bytes.length && [0x20, 0x09, 0x0a, 0x0d].includes(bytes[offset] ?? 0)) {
    offset += 1;
  }
  const first = bytes[offset];
  const structured = first === 0x7b || first === 0x5b;
  if (contentType === 'application/json') return structured;
  if (contentType === 'text/csv') return !structured;
  return false;
}
