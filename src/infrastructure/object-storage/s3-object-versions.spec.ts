import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetBucketVersioningCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  S3ServiceException,
  type S3Client,
} from '@aws-sdk/client-s3';
import { describe, expect, it, vi } from 'vitest';

import {
  eraseS3KeyPermanently,
  eraseS3PrefixPage,
  S3BucketVersioning,
} from './s3-object-versions.js';

const signal = new AbortController().signal;
const prefix = 'org/019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b2f/';

/** An S3 client whose answers the test gives per command. */
function client(answer: (command: unknown) => unknown) {
  const send = vi.fn((command: unknown) => Promise.resolve(answer(command)));
  return { send, storage: { send } as unknown as S3Client };
}

describe('S3BucketVersioning', () => {
  it('reads an enabled or suspended versioning as versioned and caches the state', async () => {
    for (const [status, versioned] of [
      ['Enabled', true],
      ['Suspended', true],
      [undefined, false],
    ] as const) {
      const { send, storage } = client(() => ({ Status: status }));
      const versioning = new S3BucketVersioning(storage, 'attachments');

      await expect(versioning.versioned(signal)).resolves.toBe(versioned);
      await expect(versioning.versioned(signal)).resolves.toBe(versioned);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]?.[0]).toBeInstanceOf(GetBucketVersioningCommand);
    }
  });

  it('fails closed when the versioning state cannot be read', async () => {
    const denied = new S3BucketVersioning(
      {
        send: () =>
          Promise.reject(
            new S3ServiceException({
              name: 'AccessDenied',
              $fault: 'client',
              $metadata: { httpStatusCode: 403 },
            }),
          ),
      } as unknown as S3Client,
      'attachments',
    );
    const unknown = new S3BucketVersioning(client(() => ({ Status: 'Paused' })).storage, 'b');

    await expect(denied.versioned(signal)).rejects.toBeInstanceOf(S3ServiceException);
    await expect(unknown.versioned(signal)).rejects.toThrow('versioning');
  });
});

describe('eraseS3PrefixPage', () => {
  it('deletes every listed version and delete marker of a versioned bucket', async () => {
    const { send, storage } = client((command) =>
      command instanceof ListObjectVersionsCommand
        ? {
            IsTruncated: false,
            Versions: [{ Key: `${prefix}a`, VersionId: 'v1' }],
            DeleteMarkers: [{ Key: `${prefix}a`, VersionId: 'null' }],
          }
        : {},
    );

    await expect(eraseS3PrefixPage(storage, 'attachments', prefix, true, signal)).resolves.toBe(
      false,
    );
    const deletion = send.mock.calls[1]?.[0];
    expect(deletion).toBeInstanceOf(DeleteObjectsCommand);
    expect((deletion as DeleteObjectsCommand).input.Delete?.Objects).toEqual([
      { Key: `${prefix}a`, VersionId: 'v1' },
      { Key: `${prefix}a`, VersionId: 'null' },
    ]);
  });

  it('deletes the current objects of a bucket without versioning and reports an empty prefix', async () => {
    const { send, storage } = client((command) =>
      command instanceof ListObjectsV2Command ? { IsTruncated: false, Contents: [] } : {},
    );

    await expect(eraseS3PrefixPage(storage, 'attachments', prefix, false, signal)).resolves.toBe(
      true,
    );
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('refuses a listing outside the prefix or a partial deletion', async () => {
    const outside = client(() => ({ IsTruncated: false, Contents: [{ Key: 'org/other' }] }));
    const partial = client((command) =>
      command instanceof ListObjectsV2Command
        ? { IsTruncated: false, Contents: [{ Key: `${prefix}a` }] }
        : { Errors: [{ Key: `${prefix}a` }] },
    );

    await expect(
      eraseS3PrefixPage(outside.storage, 'attachments', prefix, false, signal),
    ).rejects.toThrow();
    await expect(
      eraseS3PrefixPage(partial.storage, 'attachments', prefix, false, signal),
    ).rejects.toThrow('incomplete');
  });
});

describe('eraseS3KeyPermanently', () => {
  it('deletes the object of a bucket without versioning and accepts a missing one', async () => {
    const missing = new S3ServiceException({
      name: 'NotFound',
      $fault: 'client',
      $metadata: { httpStatusCode: 404 },
    });
    const send = vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(missing);
    const storage = { send } as unknown as S3Client;

    await eraseS3KeyPermanently(storage, 'attachments', 'intake/a', false, signal);
    await eraseS3KeyPermanently(storage, 'attachments', 'intake/a', false, signal);
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(DeleteObjectCommand);
  });

  it('erases every version of the key on a versioned bucket', async () => {
    let listed = false;
    const { send, storage } = client((command) => {
      if (!(command instanceof ListObjectVersionsCommand)) return {};
      if (listed) return { IsTruncated: false, Versions: [] };
      listed = true;
      return { IsTruncated: false, Versions: [{ Key: 'intake/a', VersionId: 'v1' }] };
    });

    await eraseS3KeyPermanently(storage, 'attachments', 'intake/a', true, signal);
    expect(send.mock.calls.map(([command]) => (command as object).constructor)).toEqual([
      ListObjectVersionsCommand,
      DeleteObjectsCommand,
      ListObjectVersionsCommand,
    ]);
  });
});
