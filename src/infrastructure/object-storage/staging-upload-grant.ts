import type { S3Client } from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { context } from '@opentelemetry/api';
import { suppressTracing } from '@opentelemetry/core';

import type { UploadTransferTicket } from './upload-transfer-ticket.js';

/** Multipart form that sends one file to one staging key. */
export interface StagingUploadGrant {
  // #region Properties
  /** Destination and the form fields to append unchanged before the file. */
  readonly method: 'POST';
  readonly url: string;
  readonly fields: Readonly<Record<string, string>>;

  /** Exclusive expiry, on a whole second, never after the requested limit. */
  readonly expiresAt: string;
  // #endregion
}

function policyExpiry(fields: Readonly<Record<string, string>>): number {
  if (fields.Policy === undefined) throw new Error('The signed form has no policy.');
  const policy: unknown = JSON.parse(Buffer.from(fields.Policy, 'base64').toString('utf8'));
  if (
    typeof policy !== 'object' ||
    policy === null ||
    !('expiration' in policy) ||
    typeof policy.expiration !== 'string'
  ) {
    throw new Error('The signed form has no expiry.');
  }
  return Date.parse(policy.expiration);
}

/**
 * Signs one browser transfer to an exact staging key: the provider-signed multipart POST of the
 * hosted `presigned-post` mode, restricted to the media type and to 1 byte up to `sizeBytes` (or
 * exactly `sizeBytes` with `exactLength`), or the one-shot ticket of the local relay, restricted to
 * the exact length. The transfer expires on a
 * whole second, at most `maxSeconds` after `now` and never after `expiresAt`. The caller has
 * already checked the key's namespace, the media type and the size. Signing sends no request.
 *
 * @throws {Error} When less than one second remains or the provider's policy breaks the bounds.
 */
export async function signStagingUpload(input: {
  readonly browser: S3Client;
  readonly bucket: string;
  readonly key: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly expiresAt: Date;
  readonly now: Date;
  readonly maxSeconds: number;
  readonly exactLength?: boolean;
  readonly tickets?: UploadTransferTicket | undefined;
}): Promise<StagingUploadGrant> {
  const limit = input.expiresAt.getTime();
  const now = input.now.getTime();
  let seconds = Math.min(input.maxSeconds, Math.floor((limit - now) / 1_000));
  if (!Number.isFinite(seconds) || seconds < 1) throw new Error('The transfer window closed.');
  if (input.tickets !== undefined) {
    const expiresAt = new Date(Math.floor(now / 1_000) * 1_000 + seconds * 1_000).toISOString();
    return input.tickets.issue({
      key: input.key,
      sizeBytes: input.sizeBytes,
      contentType: input.contentType,
      expiresAt,
    });
  }
  // The provider signs from its own clock reading: when it crosses a second boundary, the policy
  // can end one second after the limit, and one shorter signature keeps it within.
  for (let attempt = 0; attempt < 2 && seconds >= 1; attempt += 1, seconds -= 1) {
    const { url, fields } = await context.with(suppressTracing(context.active()), () =>
      createPresignedPost(input.browser, {
        Bucket: input.bucket,
        Key: input.key,
        Fields: { 'Content-Type': input.contentType },
        Conditions: [
          [
            'content-length-range',
            input.exactLength === true ? input.sizeBytes : 1,
            input.sizeBytes,
          ],
        ],
        Expires: seconds,
      }),
    );
    const expiration = policyExpiry(fields);
    if (!Number.isFinite(expiration) || expiration <= Date.now()) {
      throw new Error('The signed form already expired.');
    }
    if (expiration <= limit && expiration <= Date.now() + input.maxSeconds * 1_000) {
      return { method: 'POST', url, fields, expiresAt: new Date(expiration).toISOString() };
    }
  }
  throw new Error('The signed form outlives its limit.');
}
