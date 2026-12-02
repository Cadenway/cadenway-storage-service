import {
  CopyObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  S3Client,
  S3ServiceException,
  type GetObjectCommandOutput,
  type HeadObjectCommandOutput,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { context } from '@opentelemetry/api';
import { suppressTracing } from '@opentelemetry/core';
import { addAbortSignal, Readable } from 'node:stream';

import {
  eraseS3KeyPermanently,
  eraseS3PrefixPage,
  immutableS3VersionId,
  readS3BucketVersioning,
} from '../../../../../infrastructure/object-storage/s3-object-versions.js';
import { signStagingUpload } from '../../../../../infrastructure/object-storage/staging-upload-grant.js';
import type { UploadTransferTicket } from '../../../../../infrastructure/object-storage/upload-transfer-ticket.js';
import type { ImportSourceCapability } from '../../../application/models/source/import-source-capability.model.js';
import type { ImportSourceContent } from '../../../application/models/source/import-source-content.model.js';
import type { ImportSourcePromotion } from '../../../application/models/source/import-source-promotion.model.js';
import {
  ImportSourceUnavailable,
  type ImportSourceObjects,
} from '../../../application/ports/outbound/object-storage/source/import-source-objects.port.js';
import {
  IMPORT_SOURCE_PROMOTION_DEADLINE_MS,
  isImportSourceContentType,
  looksLikeImportText,
  matchesImportMediaType,
  MAX_IMPORT_SOURCE_BYTES,
} from '../../../domain/policies/source/import-source-file.policy.js';

/** Private namespace of the import files, outside `org/`, `intake/` and `profile-media/`. */
const prefix = 'import-sources/';
const identity = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const maxTransferSeconds = 300;
const requestDeadlineMs = 10_000;
const streamDeadlineMs = 60_000;
const inspectedBytes = 1024;

interface SourceKeys {
  // #region Properties
  /** Key the browser transfer writes; a provider-signed form can rewrite it until it expires. */
  readonly staging: string;

  /** Write-once copy of a verified staged version, the only key reads serve. */
  readonly stored: string;
  // #endregion
}

function checkedIdentity(value: string): string {
  const canonical = value.toLowerCase();
  if (!identity.test(canonical)) throw new ImportSourceUnavailable();
  return canonical;
}

function sourceKeys(organizationId: string, uploadId: string): SourceKeys {
  const scope = `${checkedIdentity(organizationId)}/${checkedIdentity(uploadId)}`;
  return { staging: `${prefix}staging/${scope}`, stored: `${prefix}stored/${scope}` };
}

function requireDeclaration(contentType: string, sizeBytes: number): void {
  if (
    !isImportSourceContentType(contentType) ||
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes < 1 ||
    sizeBytes > MAX_IMPORT_SOURCE_BYTES
  ) {
    throw new ImportSourceUnavailable();
  }
}

function deadline(signal?: AbortSignal, ms = requestDeadlineMs): AbortSignal {
  const budget = AbortSignal.timeout(ms);
  return signal === undefined ? budget : AbortSignal.any([signal, budget]);
}

function privateRequest<T>(request: () => Promise<T>): Promise<T> {
  return context.with(suppressTracing(context.active()), request);
}

function missing(error: unknown): boolean {
  return (
    error instanceof S3ServiceException &&
    error.$metadata.httpStatusCode === 404 &&
    error.name !== 'NoSuchBucket'
  );
}

function changed(error: unknown): boolean {
  return error instanceof S3ServiceException && error.$metadata.httpStatusCode === 412;
}

/** Whether a head describes exactly the declared length and media type. */
function matchesDeclaration(
  head: HeadObjectCommandOutput,
  contentType: string,
  sizeBytes: number,
): boolean {
  const length = head.ContentLength;
  if (length === undefined || !Number.isSafeInteger(length) || length < 0) {
    throw new ImportSourceUnavailable();
  }
  return length === sizeBytes && head.ContentType === contentType;
}

function entityTag(head: { readonly ETag?: string | undefined }): string {
  const etag = head.ETag;
  if (etag === undefined || !/^"[!#-~]{1,256}"$/u.test(etag)) throw new ImportSourceUnavailable();
  return etag;
}

/** Reads a whole bounded body, refusing more bytes than expected. */
async function boundedBody(body: unknown, limit: number, signal: AbortSignal): Promise<Buffer> {
  if (!(body instanceof Readable)) throw new ImportSourceUnavailable();
  try {
    const chunks: Uint8Array[] = [];
    let length = 0;
    for await (const chunk of addAbortSignal(signal, body) as AsyncIterable<unknown>) {
      if (!(chunk instanceof Uint8Array)) throw new ImportSourceUnavailable();
      length += chunk.length;
      if (length > limit) throw new ImportSourceUnavailable();
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } finally {
    body.destroy();
  }
}

/** Yields the body, failing unless exactly `size` bytes arrive. */
async function* exactBytes(body: Readable, size: number, signal: AbortSignal) {
  let delivered = 0;
  try {
    for await (const chunk of addAbortSignal(signal, body) as AsyncIterable<unknown>) {
      if (!(chunk instanceof Uint8Array)) throw new ImportSourceUnavailable();
      delivered += chunk.length;
      if (delivered > size) throw new ImportSourceUnavailable();
      yield chunk;
    }
    if (delivered !== size) throw new ImportSourceUnavailable();
  } finally {
    body.destroy();
  }
}

/**
 * Keeps the import files in a private namespace of their own. The browser writes the staging key;
 * a promotion inspects one staged version (length, media type, first bytes) and copies exactly
 * that version to a write-once stored key, and every read serves that copy, so a form submitted
 * again before its expiry never changes the bytes task-service reads and a rejected transfer
 * publishes nothing. Keys, URLs, fields and bytes stay out of traces and errors.
 */
export class S3ImportSourceObjects implements ImportSourceObjects {
  // #region Properties
  /** Internal endpoint used for reads, copies and erasure. */
  private readonly storage: S3Client;

  /** Browser endpoint used only to sign multipart policies. */
  private readonly browser: S3Client;

  /** The one successful verification of the erasure permissions, or the one in progress. */
  private erasureAccess: Promise<void> | undefined;
  // #endregion

  // #region Constructor
  /** Uses the service's validated S3 configuration without retries of ambiguous copies. */
  public constructor(
    private readonly bucket: string,
    configuration: S3ClientConfig,
    publicEndpoint: string,
    private readonly versionAware = false,
    private readonly transferTickets?: UploadTransferTicket,
  ) {
    const options: S3ClientConfig = {
      ...configuration,
      followRegionRedirects: false,
      maxAttempts: 1,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    };
    this.storage = new S3Client(options);
    this.browser = new S3Client({ ...options, endpoint: publicEndpoint });
  }
  // #endregion

  // #region Methods
  /** Reads the bucket's versioning and, when versioned, lists versions under the import prefix. */
  public verifyErasureAccess(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.erasureAccess ??= privateRequest(async () => {
      const budget = deadline();
      if (await readS3BucketVersioning(this.storage, this.bucket, budget)) {
        await this.storage.send(
          new ListObjectVersionsCommand({ Bucket: this.bucket, Prefix: prefix, MaxKeys: 1 }),
          { abortSignal: budget },
        );
      }
    }).catch((error: unknown) => {
      this.erasureAccess = undefined;
      throw error instanceof ImportSourceUnavailable ? error : new ImportSourceUnavailable();
    });
    return this.erasureAccess;
  }

  /** Signs the staging key for the declared media type and exact length, at most five minutes. */
  public async sign(
    input: Parameters<ImportSourceObjects['sign']>[0],
    signal?: AbortSignal,
  ): Promise<ImportSourceCapability> {
    signal?.throwIfAborted();
    requireDeclaration(input.contentType, input.sizeBytes);
    const { staging } = sourceKeys(input.organizationId, input.uploadId);
    try {
      const grant = await signStagingUpload({
        browser: this.browser,
        bucket: this.bucket,
        key: staging,
        contentType: input.contentType,
        sizeBytes: input.sizeBytes,
        expiresAt: input.expiresAt,
        now: input.now,
        maxSeconds: maxTransferSeconds,
        exactLength: true,
        tickets: this.transferTickets,
      });
      signal?.throwIfAborted();
      return { uploadId: checkedIdentity(input.uploadId), ...grant };
    } catch {
      signal?.throwIfAborted();
      throw new ImportSourceUnavailable();
    }
  }

  /** Publishes the stored copy of one inspected staged version, or reports why it cannot. */
  public async promote(
    input: Parameters<ImportSourceObjects['promote']>[0],
    signal: AbortSignal,
  ): Promise<ImportSourcePromotion> {
    signal.throwIfAborted();
    requireDeclaration(input.contentType, input.sizeBytes);
    const keys = sourceKeys(input.organizationId, input.uploadId);
    // The whole promotion ends well inside its lease, so an expired lease means it has ended.
    const budget = deadline(signal, IMPORT_SOURCE_PROMOTION_DEADLINE_MS);
    try {
      // A change of the staged object or a concurrent copy retries; three rounds settle either.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        // Only an inspected version is ever copied, so a copy already there is a verified one.
        const stored = await this.head(keys.stored, budget);
        if (stored !== null) {
          if (!matchesDeclaration(stored, input.contentType, input.sizeBytes)) {
            throw new ImportSourceUnavailable();
          }
          return { status: 'stored', etag: entityTag(stored) };
        }
        const staged = await this.head(keys.staging, budget);
        if (staged === null) return { status: 'missing' };
        if (!matchesDeclaration(staged, input.contentType, input.sizeBytes)) {
          return { status: 'mismatch' };
        }
        const etag = entityTag(staged);
        const versionId = this.versionAware ? immutableS3VersionId(staged.VersionId) : undefined;
        const first = await this.inspect(keys.staging, etag, versionId, input.sizeBytes, budget);
        if (first === null) continue;
        if (!looksLikeImportText(first) || !matchesImportMediaType(input.contentType, first)) {
          return { status: 'mismatch' };
        }
        await this.copy(keys, etag, versionId, budget);
      }
      throw new ImportSourceUnavailable();
    } catch (error) {
      signal.throwIfAborted();
      throw error instanceof ImportSourceUnavailable ? error : new ImportSourceUnavailable();
    }
  }

  /** Streams the stored copy of the published entity tag. */
  public async open(
    input: Parameters<ImportSourceObjects['open']>[0],
    signal: AbortSignal,
  ): Promise<ImportSourceContent> {
    signal.throwIfAborted();
    requireDeclaration(input.contentType, input.sizeBytes);
    const { stored } = sourceKeys(input.organizationId, input.uploadId);
    const budget = deadline(signal, streamDeadlineMs);
    let object: GetObjectCommandOutput;
    try {
      object = await privateRequest(() =>
        this.storage.send(
          new GetObjectCommand({ Bucket: this.bucket, Key: stored, IfMatch: input.etag }),
          { abortSignal: budget },
        ),
      );
    } catch {
      signal.throwIfAborted();
      throw new ImportSourceUnavailable();
    }
    const body = object.Body;
    if (
      !(body instanceof Readable) ||
      object.ContentType !== input.contentType ||
      (object.ContentLength !== undefined && object.ContentLength !== input.sizeBytes) ||
      (object.ContentEncoding !== undefined && object.ContentEncoding !== 'identity') ||
      object.ETag !== input.etag
    ) {
      if (body instanceof Readable) body.destroy();
      throw new ImportSourceUnavailable();
    }
    return {
      sizeBytes: input.sizeBytes,
      chunks: exactBytes(body, input.sizeBytes, budget),
      cancel: () => body.destroy(),
    };
  }

  /** Erases both keys for good, every version on a versioned bucket. */
  public async erase(
    input: Parameters<ImportSourceObjects['erase']>[0],
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    const keys = sourceKeys(input.organizationId, input.uploadId);
    const budget = deadline(signal);
    try {
      await privateRequest(async () => {
        const versioned = await readS3BucketVersioning(this.storage, this.bucket, budget);
        for (const key of [keys.staging, keys.stored]) {
          await eraseS3KeyPermanently(this.storage, this.bucket, key, versioned, budget);
        }
      });
    } catch {
      signal.throwIfAborted();
      throw new ImportSourceUnavailable();
    }
  }

  /** Erases one page under each of the organization's two prefixes. */
  public async eraseOrganization(organizationId: string, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    const organization = checkedIdentity(organizationId);
    const budget = deadline(signal);
    try {
      return await privateRequest(async () => {
        const versioned = await readS3BucketVersioning(this.storage, this.bucket, budget);
        let empty = true;
        for (const role of ['staging', 'stored']) {
          const page = `${prefix}${role}/${organization}/`;
          if (!(await eraseS3PrefixPage(this.storage, this.bucket, page, versioned, budget))) {
            empty = false;
          }
        }
        return empty;
      });
    } catch {
      signal.throwIfAborted();
      throw new ImportSourceUnavailable();
    }
  }

  /** Closes both endpoint clients on service shutdown. */
  public onModuleDestroy(): void {
    this.storage.destroy();
    this.browser.destroy();
  }

  private async head(key: string, signal: AbortSignal): Promise<HeadObjectCommandOutput | null> {
    try {
      return await privateRequest(() =>
        this.storage.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }), {
          abortSignal: deadline(signal),
        }),
      );
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  }

  /**
   * Reads the first bytes of the inspected staged version.
   *
   * @returns Null when the staged object changed since it was observed.
   */
  private async inspect(
    key: string,
    etag: string,
    versionId: string | undefined,
    sizeBytes: number,
    signal: AbortSignal,
  ): Promise<Buffer | null> {
    const length = Math.min(sizeBytes, inspectedBytes);
    const budget = deadline(signal);
    let object: GetObjectCommandOutput;
    try {
      object = await privateRequest(() =>
        this.storage.send(
          new GetObjectCommand({
            Bucket: this.bucket,
            Key: key,
            IfMatch: etag,
            VersionId: versionId,
            Range: `bytes=0-${String(length - 1)}`,
          }),
          { abortSignal: budget },
        ),
      );
    } catch (error) {
      if (changed(error) || missing(error)) return null;
      throw error;
    }
    const bytes = await boundedBody(object.Body, length, budget);
    if (bytes.length !== length || object.ETag !== etag) throw new ImportSourceUnavailable();
    return bytes;
  }

  /**
   * Copies the inspected staged version to the write-once key. A staged object changed since its
   * inspection, or a copy another promotion published first, leaves the next round to decide.
   */
  private async copy(
    keys: SourceKeys,
    etag: string,
    versionId: string | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const source = `${this.bucket}/${keys.staging}`;
    try {
      await privateRequest(() =>
        this.storage.send(
          new CopyObjectCommand({
            Bucket: this.bucket,
            Key: keys.stored,
            CopySource:
              versionId === undefined
                ? source
                : `${source}?versionId=${encodeURIComponent(versionId)}`,
            CopySourceIfMatch: etag,
            IfNoneMatch: '*',
          }),
          { abortSignal: deadline(signal) },
        ),
      );
    } catch (error) {
      if (!changed(error) && !missing(error)) throw error;
    }
  }
  // #endregion
}
