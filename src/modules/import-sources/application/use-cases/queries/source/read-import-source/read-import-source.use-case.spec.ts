import { describe, expect, it, vi } from 'vitest';

import { ImportSource } from '../../../../../domain/aggregates/source/import-source.aggregate.js';
import { ImportSourceError } from '../../../../../domain/errors/source/import-source.error.js';
import type { ImportSourceContent } from '../../../../models/source/import-source-content.model.js';
import type { ImportSourceOpening } from '../../../../models/source/import-source-opening.model.js';
import type { ImportSourceObjects } from '../../../../ports/outbound/object-storage/source/import-source-objects.port.js';
import type { ImportSourceUnitOfWork } from '../../../../ports/outbound/transactions/source/import-source-unit-of-work.port.js';
import { ReadImportSource } from './read-import-source.use-case.js';

const organizationId = '01938f6e-6d1a-7c3e-9a51-2f0c4b8d7e10';
const uploadId = '019a7010-4b5c-7d6e-8f7a-9b0c1d2e3f50';
const now = new Date('2026-11-20T14:00:00.000Z');
const pending = ImportSource.reserve(
  {
    organizationId,
    uploadId,
    uploaderUserId: '01938f6e-8a42-7d5b-b2c9-5e1f3a6d9c24',
    fileName: 'sprint-14.csv',
    contentType: 'text/csv',
    sizeBytes: 12,
    expiresAt: new Date('2026-11-20T14:05:00.000Z'),
  },
  new Date('2026-11-20T14:05:00.000Z'),
  now,
);
const content: ImportSourceContent = {
  sizeBytes: 12,
  chunks: (async function* () {
    yield await Promise.resolve(Buffer.from('Key,Summary\n'));
  })(),
  cancel: () => undefined,
};

function setUp(source: ImportSource | null, opening: ImportSourceOpening) {
  const find = vi.fn(() => Promise.resolve(source));
  const work: ImportSourceUnitOfWork = {
    run: (_organizationId, run) =>
      run({
        find,
        lock: () => Promise.reject(new Error('unused')),
        readCapability: () => Promise.reject(new Error('unused')),
        insert: () => Promise.reject(new Error('unused')),
        save: () => Promise.reject(new Error('unused')),
      }),
  };
  const open = vi.fn<ImportSourceObjects['open']>().mockResolvedValue(opening);
  const objects: ImportSourceObjects = {
    sign: () => Promise.reject(new Error('unused')),
    open,
    erase: () => Promise.reject(new Error('unused')),
  };
  return { useCase: new ReadImportSource(work, objects), open, find };
}

async function reason(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof ImportSourceError) return error.reason;
    throw error;
  }
  throw new Error('The read was not refused.');
}

describe('ReadImportSource', () => {
  const signal = new AbortController().signal;

  it('opens the declared object of the organization and returns its verified stream', async () => {
    const { useCase, open, find } = setUp(pending, { status: 'ready', content });

    await expect(useCase.execute({ organizationId, uploadId, signal })).resolves.toEqual({
      content,
    });
    expect(find).toHaveBeenCalledExactlyOnceWith(uploadId);
    expect(open).toHaveBeenCalledExactlyOnceWith(
      { organizationId, uploadId, contentType: 'text/csv', sizeBytes: 12 },
      signal,
    );
  });

  it('answers not found for an unknown, foreign or deleted source without touching storage', async () => {
    const unknown = setUp(null, { status: 'ready', content });
    expect(await reason(unknown.useCase.execute({ organizationId, uploadId, signal }))).toBe(
      'not-found',
    );
    expect(unknown.open).not.toHaveBeenCalled();

    const deleted = setUp(pending.delete(now), { status: 'ready', content });
    expect(await reason(deleted.useCase.execute({ organizationId, uploadId, signal }))).toBe(
      'not-found',
    );
    expect(deleted.open).not.toHaveBeenCalled();
  });

  it('distinguishes a transfer that never arrived from a file that breaks its declaration', async () => {
    const missing = setUp(pending, { status: 'missing' });
    expect(await reason(missing.useCase.execute({ organizationId, uploadId, signal }))).toBe(
      'upload-not-ready',
    );
    const mismatch = setUp(pending, { status: 'mismatch' });
    expect(await reason(mismatch.useCase.execute({ organizationId, uploadId, signal }))).toBe(
      'upload-metadata-mismatch',
    );
  });
});
