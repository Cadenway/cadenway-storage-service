import { randomBytes } from 'node:crypto';

import { S3Client } from '@aws-sdk/client-s3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { signStagingUpload } from './staging-upload-grant.js';
import { UploadTransferTicket } from './upload-transfer-ticket.js';

const browser = new S3Client({
  endpoint: 'https://files.example.test',
  region: 'garage',
  forcePathStyle: true,
  credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture' },
});
const key =
  'import-sources/staging/01938f6e-6d1a-7c3e-9a51-2f0c4b8d7e10/019a7010-4b5c-7d6e-8f7a-9b0c1d2e3f50';

function policy(fields: Readonly<Record<string, string>>): {
  readonly expiration: string;
  readonly conditions: readonly unknown[];
} {
  return JSON.parse(Buffer.from(fields.Policy ?? '', 'base64').toString('utf8')) as {
    expiration: string;
    conditions: unknown[];
  };
}

describe('signStagingUpload', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('restricts the form to the key, the media type and the declared length within five minutes', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-20T14:00:00.450Z') });
    const grant = await signStagingUpload({
      browser,
      bucket: 'cadenway-local',
      key,
      contentType: 'text/csv',
      sizeBytes: 20_971_520,
      expiresAt: new Date('2026-11-20T14:30:00.000Z'),
      now: new Date(),
      maxSeconds: 300,
    });

    expect(grant.method).toBe('POST');
    expect(grant.expiresAt).toBe('2026-11-20T14:05:00.000Z');
    const signed = policy(grant.fields);
    expect(signed.expiration).toBe('2026-11-20T14:05:00Z');
    expect(signed.conditions).toEqual(
      expect.arrayContaining([
        ['content-length-range', 1, 20_971_520],
        { 'Content-Type': 'text/csv' },
        { key },
      ]),
    );
  });

  it('requires exactly the declared length when asked, and keeps the range otherwise', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-20T14:00:00.450Z') });
    const input = {
      browser,
      bucket: 'cadenway-local',
      key,
      contentType: 'text/csv',
      sizeBytes: 184_320,
      expiresAt: new Date('2026-11-20T14:05:00.000Z'),
      now: new Date(),
      maxSeconds: 300,
    };

    const exact = await signStagingUpload({ ...input, exactLength: true });
    expect(policy(exact.fields).conditions).toContainEqual([
      'content-length-range',
      184_320,
      184_320,
    ]);
    const ranged = await signStagingUpload(input);
    expect(policy(ranged.fields).conditions).toContainEqual(['content-length-range', 1, 184_320]);
  });

  it('never outlives the reservation and refuses a window under one second', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-20T14:00:00.450Z') });
    const input = {
      browser,
      bucket: 'cadenway-local',
      key,
      contentType: 'application/json',
      sizeBytes: 2_048,
      now: new Date(),
      maxSeconds: 300,
    };

    const grant = await signStagingUpload({
      ...input,
      expiresAt: new Date('2026-11-20T14:00:46.000Z'),
    });
    expect(grant.expiresAt).toBe('2026-11-20T14:00:45.000Z');
    await expect(
      signStagingUpload({ ...input, expiresAt: new Date('2026-11-20T14:00:01.000Z') }),
    ).rejects.toThrow();
  });

  it('issues a one-shot ticket with the same bounded expiry in the local relay mode', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-20T14:00:00.450Z') });
    const tickets = new UploadTransferTicket('http://127.0.0.1/internal/v1/upload-transfers', {
      activeKeyId: 'fixture',
      keys: [{ id: 'fixture', key: randomBytes(32).toString('base64url') }],
    });

    const grant = await signStagingUpload({
      browser,
      bucket: 'cadenway-local',
      key,
      contentType: 'text/csv',
      sizeBytes: 184_320,
      expiresAt: new Date('2026-11-20T14:10:00.000Z'),
      now: new Date(),
      maxSeconds: 300,
      tickets,
    });

    expect(grant.expiresAt).toBe('2026-11-20T14:05:00.000Z');
    expect(tickets.open(grant.fields.ticket ?? '')).toEqual({
      key,
      sizeBytes: 184_320,
      contentType: 'text/csv',
      expiresAt: '2026-11-20T14:05:00.000Z',
    });
  });
});
