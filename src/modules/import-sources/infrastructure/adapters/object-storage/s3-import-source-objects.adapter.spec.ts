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
  /** Method, path, query and headers of a request sent to the fake object store. */
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, unknown>>;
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

function head(length = csv.length, contentType = 'text/csv', tag = etag): HandlerResponse {
  return response(200, {
    'content-type': contentType,
    'content-length': String(length),
    etag: tag,
  });
}

function firstBytes(bytes: Buffer): HandlerResponse {
  const length = Math.min(bytes.length, 1024);
  return response(
    206,
    {
      'content-type': 'text/csv',
      'content-length': String(length),
      'content-range': `bytes 0-${String(length - 1)}/${String(bytes.length)}`,
      etag,
    },
    Readable.from([bytes.subarray(0, length)]),
  );
}

function object(bytes: Buffer, length = bytes.length): HandlerResponse {
  return response(
    200,
    { 'content-type': 'text/csv', 'content-length': String(length), etag },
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

  it('inspects the staged version before copying exactly that version to the write-once key', async () => {
    const { handle, objects } = fixture();
    handle
      .mockResolvedValueOnce(response(404))
      .mockResolvedValueOnce(head())
      .mockResolvedValueOnce(firstBytes(csv))
      .mockResolvedValueOnce(copied())
      .mockResolvedValueOnce(head());

    await expect(objects.promote(source, signal)).resolves.toEqual({ status: 'stored', etag });

    const sent = requests(handle);
    expect(sent.map(described)).toEqual([
      `HEAD /cadenway-local/${stored}`,
      `HEAD /cadenway-local/${staging}`,
      `GET /cadenway-local/${staging}`,
      `PUT /cadenway-local/${stored}`,
      `HEAD /cadenway-local/${stored}`,
    ]);
    expect(sent[2]?.headers).toMatchObject({ 'if-match': etag, range: 'bytes=0-29' });
    expect(sent[3]?.headers).toMatchObject({
      'x-amz-copy-source': `cadenway-local/${staging}`,
      'x-amz-copy-source-if-match': etag,
      'if-none-match': '*',
    });
  });

  it('keeps a copy already published by another promotion', async () => {
    const { handle, objects } = fixture();
    handle.mockResolvedValueOnce(head(csv.length, 'text/csv', '"published"'));

    await expect(objects.promote(source, signal)).resolves.toEqual({
      status: 'stored',
      etag: '"published"',
    });
    expect(handle).toHaveBeenCalledOnce();
  });

  it('reports a transfer that never arrived as missing', async () => {
    const { handle, objects } = fixture();
    handle.mockResolvedValueOnce(response(404)).mockResolvedValueOnce(response(404));

    await expect(objects.promote(source, signal)).resolves.toEqual({ status: 'missing' });
  });

  it('publishes nothing for a staged length or media type other than the declaration', async () => {
    for (const staged of [head(csv.length + 1), head(csv.length, 'application/json')]) {
      const { handle, objects } = fixture();
      handle.mockResolvedValueOnce(response(404)).mockResolvedValueOnce(staged);

      await expect(objects.promote(source, signal)).resolves.toEqual({ status: 'mismatch' });
      expect(handle).toHaveBeenCalledTimes(2);
    }
  });

  it('publishes nothing for binary first bytes, so a corrected transfer can still pass', async () => {
    const { handle, objects } = fixture();
    const binary = Buffer.concat([Buffer.from('Key\u0000'), Buffer.alloc(csv.length - 4, 0x41)]);
    handle
      .mockResolvedValueOnce(response(404))
      .mockResolvedValueOnce(head())
      .mockResolvedValueOnce(firstBytes(binary));

    await expect(objects.promote(source, signal)).resolves.toEqual({ status: 'mismatch' });
    expect(requests(handle).map(({ method }) => method)).toEqual(['HEAD', 'HEAD', 'GET']);

    handle
      .mockResolvedValueOnce(response(404))
      .mockResolvedValueOnce(head())
      .mockResolvedValueOnce(firstBytes(csv))
      .mockResolvedValueOnce(copied())
      .mockResolvedValueOnce(head());
    await expect(objects.promote(source, signal)).resolves.toEqual({ status: 'stored', etag });
  });

  it('accepts a CSV whose header starts like a binary signature', async () => {
    const { handle, objects } = fixture();
    const header = Buffer.from('BM,Summary\nMZ,Sprint 14,CAD-482\n');
    handle
      .mockResolvedValueOnce(response(404))
      .mockResolvedValueOnce(head(header.length))
      .mockResolvedValueOnce(firstBytes(header))
      .mockResolvedValueOnce(copied())
      .mockResolvedValueOnce(head(header.length));

    await expect(objects.promote({ ...source, sizeBytes: header.length }, signal)).resolves.toEqual(
      { status: 'stored', etag },
    );
  });

  it('publishes nothing when the first bytes contradict the declared media type', async () => {
    const json = Buffer.from('{"boards":[]}');
    const { handle, objects } = fixture();
    handle
      .mockResolvedValueOnce(response(404))
      .mockResolvedValueOnce(head(json.length))
      .mockResolvedValueOnce(firstBytes(json));

    await expect(objects.promote({ ...source, sizeBytes: json.length }, signal)).resolves.toEqual({
      status: 'mismatch',
    });
    expect(requests(handle).map(({ method }) => method)).toEqual(['HEAD', 'HEAD', 'GET']);
  });

  it('verifies the erasure permissions once and retries a failed verification', async () => {
    const versioning = (status: string): HandlerResponse =>
      response(
        200,
        { 'content-type': 'application/xml' },
        Buffer.from(
          `<VersioningConfiguration><Status>${status}</Status></VersioningConfiguration>`,
        ),
      );
    const { handle, objects } = fixture();
    handle
      .mockResolvedValueOnce(response(403))
      .mockResolvedValueOnce(versioning('Enabled'))
      .mockResolvedValueOnce(
        response(
          200,
          { 'content-type': 'application/xml' },
          Buffer.from('<ListVersionsResult><IsTruncated>false</IsTruncated></ListVersionsResult>'),
        ),
      );

    await expect(objects.verifyErasureAccess(signal)).rejects.toBeInstanceOf(
      ImportSourceUnavailable,
    );
    await objects.verifyErasureAccess(signal);
    await objects.verifyErasureAccess(signal);
    const sent = requests(handle);
    expect(sent).toHaveLength(3);
    expect(sent[2]?.query).toMatchObject({ prefix: 'import-sources/', 'max-keys': '1' });
  });

  it('streams the published copy bound to its entity tag', async () => {
    const { handle, objects } = fixture();
    handle.mockResolvedValueOnce(object(csv));

    const content = await objects.open({ ...source, etag }, signal);
    expect(await bytesOf(content.chunks)).toEqual(csv);
    expect(requests(handle)[0]?.headers).toMatchObject({ 'if-match': etag });
  });

  it('fails the stream when the object delivers fewer bytes than declared', async () => {
    const { handle, objects } = fixture();
    handle.mockResolvedValueOnce(
      response(200, { 'content-type': 'text/csv', etag }, Readable.from([csv.subarray(0, 10)])),
    );

    const content = await objects.open({ ...source, etag }, signal);
    await expect(bytesOf(content.chunks)).rejects.toBeInstanceOf(ImportSourceUnavailable);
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

  it('erases a page under both prefixes of a deleted organization', async () => {
    const { handle, objects } = fixture();
    const empty = response(
      200,
      { 'content-type': 'application/xml' },
      Buffer.from('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>'),
    );
    handle
      .mockResolvedValueOnce(
        response(
          200,
          { 'content-type': 'application/xml' },
          Buffer.from('<VersioningConfiguration/>'),
        ),
      )
      .mockResolvedValueOnce(empty)
      .mockResolvedValueOnce(
        response(
          200,
          { 'content-type': 'application/xml' },
          Buffer.from('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>'),
        ),
      );

    await expect(objects.eraseOrganization(organizationId, signal)).resolves.toBe(true);
    expect(requests(handle).map(({ query }) => query.prefix)).toEqual([
      undefined,
      `import-sources/staging/${organizationId}/`,
      `import-sources/stored/${organizationId}/`,
    ]);
  });

  it('hides provider failures behind an unavailable error', async () => {
    const { handle, objects } = fixture();
    handle.mockResolvedValueOnce(response(500));

    await expect(objects.promote(source, signal)).rejects.toBeInstanceOf(ImportSourceUnavailable);
  });

  it('signs only the staging key of the declared source, for exactly the declared length', async () => {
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
    const policy = JSON.parse(
      Buffer.from(capability.fields.Policy ?? '', 'base64').toString('utf8'),
    ) as { conditions: unknown[] };
    expect(policy.conditions).toContainEqual(['content-length-range', csv.length, csv.length]);
    await expect(
      objects.sign({ ...source, contentType: 'application/zip', expiresAt: now, now }),
    ).rejects.toBeInstanceOf(ImportSourceUnavailable);
  });
});
