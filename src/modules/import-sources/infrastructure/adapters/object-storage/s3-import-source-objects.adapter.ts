import {
  CopyObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  S3Client,
  S3ServiceException,
  type GetObjectCommandOutput,
  type HeadObjectCommandOutput,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { context } from '@opentelemetry/api';
import { suppressTracing } from '@opentelemetry/core';
import { fileTypeFromBuffer } from 'file-type';
import { addAbortSignal, Readable } from 'node:stream';

import {
  eraseS3KeyPermanently,
  immutableS3VersionId,
  readS3BucketVersioning,
} from '../../../../../infrastructure/object-storage/s3-object-versions.js';
import { signStagingUpload } from '../../../../../infrastructure/object-storage/staging-upload-grant.js';
import type { UploadTransferTicket } from '../../../../../infrastructure/object-storage/upload-transfer-ticket.js';
import type { ImportSourceCapability } from '../../../application/models/source/import-source-capability.model.js';
import type { ImportSourceContent } from '../../../application/models/source/import-source-content.model.js';
import type { ImportSourceOpening } from '../../../application/models/source/import-source-opening.model.js';
import {
  ImportSourceUnavailable,
  type ImportSourceObjects,
} from '../../../application/ports/outbound/object-storage/source/import-source-objects.port.js';
import {
  isImportSourceContentType,
  MAX_IMPORT_SOURCE_BYTES,
} from '../../../domain/policies/source/import-source-file.policy.js';

/** Private namespace of the import files, outside `org/`, `intake/` and `profile-media/`. */
const prefix = 'import-sources/';
const identity = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const maxTransferSeconds = 300;
const requestDeadlineMs = 10_000;
const streamDeadlineMs = 60_000;
const detectionBytes = 4 * 1024;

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

function entityTag(head: HeadObjectCommandOutput): string {
  const etag = head.ETag;
  if (etag === undefined || !/^"[!#-~]{1,256}"$/u.test(etag)) throw new ImportSourceUnavailable();
  return etag;
}

/** Reads chunks until `bytes` are buffered or the stream ends. */
async function readPrefix(
  iterator: AsyncIterator<unknown>,
  bytes: number,
): Promise<{ readonly chunks: Uint8Array[]; readonly length: number; readonly done: boolean }> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (length < bytes) {
    const next = await iterator.next();
    if (next.done === true) return { chunks, length, done: true };
    if (!(next.value instanceof Uint8Array)) throw new ImportSourceUnavailable();
    chunks.push(next.value);
    length += next.value.length;
  }
  return { chunks, length, done: false };
}

/** Yields the buffered prefix, then the rest, failing unless exactly `size` bytes arrive. */
async function* exactBytes(
  buffered: readonly Uint8Array[],
  done: boolean,
  iterator: AsyncIterator<unknown>,
  size: number,
  body: Readable,
): AsyncGenerator<Uint8Array> {
  let delivered = 0;
  try {
    for (const chunk of buffered) {
      delivered += chunk.length;
      if (delivered > size) throw new ImportSourceUnavailable();
      yield chunk;
    }
    if (!done) {
      for (let next = await iterator.next(); next.done !== true; next = await iterator.next()) {
        if (!(next.value instanceof Uint8Array)) throw new ImportSourceUnavailable();
        delivered += next.value.length;
        if (delivered > size) throw new ImportSourceUnavailable();
        yield next.value;
      }
    }
    if (delivered !== size) throw new ImportSourceUnavailable();
  } finally {
    body.destroy();
  }
}

/**
 * Keeps the import files in a private namespace of their own. The browser writes the staging key;
 * the first read copies one verified staged version to a write-once stored key, and every read
 * serves that copy, so that a form submitted again before its expiry never changes the bytes
 * task-service reads. Keys, URLs, fields and bytes stay out of traces and errors.
 */
export class S3ImportSourceObjects implements ImportSourceObjects {
  // #region Properties
  /** Internal endpoint used for reads, copies and erasure. */
  private readonly storage: S3Client;

  /** Browser endpoint used only to sign multipart policies. */
  private readonly browser: S3Client;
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
  /** Signs the staging key for the declared media type and length, at most five minutes. */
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
        tickets: this.transferTickets,
      });
      signal?.throwIfAborted();
      return { uploadId: checkedIdentity(input.uploadId), ...grant };
    } catch {
      signal?.throwIfAborted();
      throw new ImportSourceUnavailable();
    }
  }

  /** Opens the stored copy, making it from a verified staged version on the first read. */
  public async open(
    input: Parameters<ImportSourceObjects['open']>[0],
    signal: AbortSignal,
  ): Promise<ImportSourceOpening> {
    signal.throwIfAborted();
    requireDeclaration(input.contentType, input.sizeBytes);
    const keys = sourceKeys(input.organizationId, input.uploadId);
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const stored = await this.head(keys.stored, signal);
        if (stored !== null) {
          if (!matchesDeclaration(stored, input.contentType, input.sizeBytes)) {
            return { status: 'mismatch' };
          }
          const opened = await this.stream(keys.stored, entityTag(stored), input, signal);
          if (opened !== null) return opened;
          continue;
        }
        const promoted = await this.promote(keys, input, signal);
        if (promoted !== 'copied') return { status: promoted };
      }
      throw new ImportSourceUnavailable();
    } catch (error) {
      signal.throwIfAborted();
      throw error instanceof ImportSourceUnavailable ? error : new ImportSourceUnavailable();
    }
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

  /** Copies the observed staged version once; a concurrent copy or a rewrite retries the read. */
  private async promote(
    keys: SourceKeys,
    input: { readonly contentType: string; readonly sizeBytes: number },
    signal: AbortSignal,
  ): Promise<'copied' | 'missing' | 'mismatch'> {
    const staged = await this.head(keys.staging, signal);
    if (staged === null) return 'missing';
    if (!matchesDeclaration(staged, input.contentType, input.sizeBytes)) return 'mismatch';
    const versionId = this.versionAware ? immutableS3VersionId(staged.VersionId) : undefined;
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
            CopySourceIfMatch: entityTag(staged),
            IfNoneMatch: '*',
          }),
          { abortSignal: deadline(signal) },
        ),
      );
    } catch (error) {
      if (!changed(error) && !missing(error)) throw error;
    }
    return 'copied';
  }

  /**
   * Streams the stored copy of the observed generation after a type detection on its first bytes:
   * a JSON or CSV file is text, so any binary signature is a mismatch.
   *
   * @returns Null when the copy changed since it was observed.
   */
  private async stream(
    key: string,
    etag: string,
    input: { readonly contentType: string; readonly sizeBytes: number },
    signal: AbortSignal,
  ): Promise<ImportSourceOpening | null> {
    const budget = deadline(signal, streamDeadlineMs);
    let object: GetObjectCommandOutput;
    try {
      object = await privateRequest(() =>
        this.storage.send(new GetObjectCommand({ Bucket: this.bucket, Key: key, IfMatch: etag }), {
          abortSignal: budget,
        }),
      );
    } catch (error) {
      if (changed(error) || missing(error)) return null;
      throw error;
    }
    const body = object.Body;
    if (!(body instanceof Readable)) throw new ImportSourceUnavailable();
    try {
      if (
        object.ContentType !== input.contentType ||
        (object.ContentLength !== undefined && object.ContentLength !== input.sizeBytes) ||
        (object.ContentEncoding !== undefined && object.ContentEncoding !== 'identity') ||
        object.ETag !== etag
      ) {
        throw new ImportSourceUnavailable();
      }
      const iterator = (addAbortSignal(budget, body) as AsyncIterable<unknown>)[
        Symbol.asyncIterator
      ]();
      const head = await readPrefix(iterator, detectionBytes);
      const sample = Buffer.concat(head.chunks).subarray(0, detectionBytes);
      if ((await fileTypeFromBuffer(sample)) !== undefined) {
        body.destroy();
        return { status: 'mismatch' };
      }
      const content: ImportSourceContent = {
        sizeBytes: input.sizeBytes,
        chunks: exactBytes(head.chunks, head.done, iterator, input.sizeBytes, body),
        cancel: () => body.destroy(),
      };
      return { status: 'ready', content };
    } catch (error) {
      body.destroy();
      throw error;
    }
  }
  // #endregion
}
