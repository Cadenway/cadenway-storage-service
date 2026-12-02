import type { S3Client } from '@aws-sdk/client-s3';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ImportSourceUnavailable } from '../../../application/ports/outbound/object-storage/source/import-source-objects.port.js';
import { S3ImportSourceObjects } from './s3-import-source-objects.adapter.js';

const organizationId = '01938f6e-6d1a-7c3e-9a51-2f0c4b8d7e10';
const uploadId = '019a7010-4b5c-7d6e-8f7a-9b0c1d2e3f50';
const staging = `import-sources/staging/${organizationId}/${uploadId}`;
const stored = `import-sources/stored/${organizationId}/${uploadId}`;
const csv = Buffer.from('Key,Summary\nCAD-482,Sprint 14\n');
const source = { organizationId, uploadId, contentType: 'text/csv', sizeBytes: csv.length };
const etag = '"generation-1"';

type Handler = S3Client['config']['requestHandler'];
type HandlerResponse = Awaited<ReturnType<Handler['handle']>>;
interface RecordedRequest {
  // #region Properties
  /** Method, path and headers of a request sent to the fake object store. */
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  // #endregion
}
const adapters: S3ImportSourceObjects[] = [];

function fixture() {
  const handle = vi.fn<Handler['handle']>();
  const objects = new S3ImportSourceObjects(
    'cadenway-local',
    {
      credentials: { accessKeyId: 'unit-fixture', secretAccessKey: 'not-a-real-credential' },
      region: 'garage',
      endpoint: 'https://store.internal.example.test',
      forcePathStyle: true,
      requestHandler: { handle, destroy: vi.fn() },
    },
    'https://files.example.test',
  );
  adapters.push(objects);
  return { handle, objects };
}

function response(
  statusCode: number,
  headers: Record<string, string> = {},
  body: Buffer | Readable = Buffer.alloc(0),
): HandlerResponse {
  return { response: { statusCode, headers, body } };
}

function head(length = csv.length, contentType = 'text/csv'): HandlerResponse {
  return response(200, {
    'content-type': contentType,
    'content-length': String(length),
    etag,
  });
}

function object(bytes: Buffer): HandlerResponse {
  return response(
    200,
    { 'content-type': 'text/csv', 'content-length': String(bytes.length), etag },
    Readable.from([bytes]),
  );
}

function copied(): HandlerResponse {
  return response(
    200,
    { 'content-type': 'application/xml' },
    Buffer.from(`<CopyObjectResult><ETag>${etag}</ETag></CopyObjectResult>`),
  );
}

function requests(handle: ReturnType<typeof fixture>['handle']): readonly RecordedRequest[] {
  return handle.mock.calls.map(([request]) => request as RecordedRequest);
}

function described(request: RecordedRequest): string {
  return `${request.method} ${decodeURIComponent(request.path)}`;
}

async function bytesOf(chunks: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  for await (const chunk of chunks) parts.push(chunk);
  return Buffer.concat(parts);
}

describe('S3ImportSourceObjects', () => {
  const signal = new AbortController().signal;

  afterEach(() => {
    for (const adapter of adapters.splice(0)) adapter.onModuleDestroy();
  });

  it('copies the verified staged version once to the write-once key, then streams that copy', async () => {
    const { handle, objects } = fixture();
    handle
      .mockResolvedValueOnce(response(404))
      .mockResolvedValueOnce(head())
      .mockResolvedValueOnce(copied())
      .mockResolvedValueOnce(head())
      .mockResolvedValueOnce(object(csv));

    const opening = await objects.open(source, signal);
    if (opening.status !== 'ready') throw new Error('The source was not opened.');
    expect(await bytesOf(opening.content.chunks)).toEqual(csv);

    const sent = requests(handle);
    expect(sent.map(described)).toEqual([
      `HEAD /cadenway-local/${stored}`,
      `HEAD /cadenway-local/${staging}`,
      `PUT /cadenway-local/${stored}`,
      `HEAD /cadenway-local/${stored}`,
      `GET /cadenway-local/${stored}`,
    ]);
    expect(sent[2]?.headers).toMatchObject({
      'x-amz-copy-source': `cadenway-local/${staging}`,
      'x-amz-copy-source-if-match': etag,
      'if-none-match': '*',
    });
    expect(sent[4]?.headers).toMatchObject({ 'if-match': etag });
  });

  it('reports a transfer that never arrived as missing', async () => {
    const { handle, objects } = fixture();
    handle.mockResolvedValueOnce(response(404)).mockResolvedValueOnce(response(404));

    await expect(objects.open(source, signal)).resolves.toEqual({ status: 'missing' });
  });

  it('reports a staged length or media type other than the declaration without copying', async () => {
    for (const staged of [head(csv.length + 1), head(csv.length, 'application/json')]) {
      const { handle, objects } = fixture();
      handle.mockResolvedValueOnce(response(404)).mockResolvedValueOnce(staged);

      await expect(objects.open(source, signal)).resolves.toEqual({ status: 'mismatch' });
      expect(handle).toHaveBeenCalledTimes(2);
    }
  });

  it('reports a file with a binary signature as a type mismatch', async () => {
    const { handle, objects } = fixture();
    const zip = Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      Buffer.alloc(csv.length - 4),
    ]);
    handle.mockResolvedValueOnce(head()).mockResolvedValueOnce(object(zip));

    await expect(objects.open(source, signal)).resolves.toEqual({ status: 'mismatch' });
  });

  it('fails the stream when the object delivers fewer bytes than declared', async () => {
    const { handle, objects } = fixture();
    handle
      .mockResolvedValueOnce(head())
      .mockResolvedValueOnce(
        response(200, { 'content-type': 'text/csv', etag }, Readable.from([csv.subarray(0, 10)])),
      );

    const opening = await objects.open(source, signal);
    if (opening.status !== 'ready') throw new Error('The source was not opened.');
    await expect(bytesOf(opening.content.chunks)).rejects.toBeInstanceOf(ImportSourceUnavailable);
  });

  it('erases the staged and the stored keys and treats absent ones as erased', async () => {
    const { handle, objects } = fixture();
    handle
      .mockResolvedValueOnce(
        response(
          200,
          { 'content-type': 'application/xml' },
          Buffer.from('<VersioningConfiguration/>'),
        ),
      )
      .mockResolvedValueOnce(response(204))
      .mockResolvedValueOnce(response(404));

    await objects.erase({ organizationId, uploadId }, signal);
    expect(requests(handle).map(described)).toEqual([
      'GET /cadenway-local/',
      `DELETE /cadenway-local/${staging}`,
      `DELETE /cadenway-local/${stored}`,
    ]);
  });

  it('hides provider failures behind an unavailable error', async () => {
    const { handle, objects } = fixture();
    handle.mockResolvedValueOnce(response(500));

    await expect(objects.open(source, signal)).rejects.toBeInstanceOf(ImportSourceUnavailable);
  });

  it('signs only the staging key of the declared source', async () => {
    const { objects } = fixture();
    const now = new Date();
    const capability = await objects.sign({
      ...source,
      expiresAt: new Date(now.getTime() + 120_000),
      now,
    });

    expect(capability.uploadId).toBe(uploadId);
    expect(capability.fields.key).toBe(staging);
    expect(capability.fields['Content-Type']).toBe('text/csv');
    await expect(
      objects.sign({ ...source, contentType: 'application/zip', expiresAt: now, now }),
    ).rejects.toBeInstanceOf(ImportSourceUnavailable);
  });
});
