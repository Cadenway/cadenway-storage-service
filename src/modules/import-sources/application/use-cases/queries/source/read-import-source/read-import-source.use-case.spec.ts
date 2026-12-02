import { describe, expect, it, vi } from 'vitest';

import { ImportSource } from '../../../../../domain/aggregates/source/import-source.aggregate.js';
import { ImportSourceError } from '../../../../../domain/errors/source/import-source.error.js';
import type { ImportSourceContent } from '../../../../models/source/import-source-content.model.js';
import type { ImportSourcePromotion } from '../../../../models/source/import-source-promotion.model.js';
import type { ImportSourceTransaction } from '../../../../models/source/import-source-transaction.model.js';
import { ImportSourceUnavailable } from '../../../../models/source/import-source-unavailable.model.js';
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
const etag = '"generation-1"';
const target = { organizationId, uploadId, contentType: 'text/csv', sizeBytes: 12 };
const content: ImportSourceContent = {
  sizeBytes: 12,
  chunks: (async function* () {
    yield await Promise.resolve(Buffer.from('Key,Summary\n'));
  })(),
  cancel: () => undefined,
};

function unused(): Promise<never> {
  return Promise.reject(new Error('unused'));
}

function setUp(initial: ImportSource | null, storedEtag: string | null = null) {
  let row = initial;
  let published = storedEtag;
  const events: string[] = [];
  const store: ImportSourceTransaction = {
    find: unused,
    lock: () => Promise.resolve(row === null ? null : { source: row, storedEtag: published }),
    readCapability: unused,
    isOrganizationFenced: unused,
    insert: unused,
    insertTombstone: unused,
    save: unused,
    beginPromotion: () => {
      events.push('begin');
      return Promise.resolve();
    },
    completePromotion: (source, tag) => {
      events.push('complete');
      row = source;
      published = tag;
      return Promise.resolve();
    },
    abandonPromotion: () => {
      events.push('abandon');
      return Promise.resolve();
    },
    fenceOrganization: unused,
    promotionInFlight: unused,
    forgetOrganizationSources: unused,
  };
  const work: ImportSourceUnitOfWork = {
    run: async (_organizationId, run) => {
      const result = await run(store);
      events.push('commit');
      return result;
    },
  };
  const promote = vi.fn<ImportSourceObjects['promote']>(() => {
    events.push('copy');
    return Promise.resolve<ImportSourcePromotion>({ status: 'stored', etag });
  });
  const open = vi.fn<ImportSourceObjects['open']>().mockResolvedValue(content);
  const objects: ImportSourceObjects = {
    sign: unused,
    promote,
    open,
    erase: unused,
    eraseOrganization: unused,
  };
  const clock = { now: vi.fn(() => now) };
  const deleteRow = () => {
    if (row !== null) row = row.delete(now);
  };
  return {
    useCase: new ReadImportSource(work, objects, clock),
    promote,
    open,
    events,
    clock,
    deleteRow,
  };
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

  it('records the promotion before the copy and publishes the copy before streaming it', async () => {
    const { useCase, promote, open, events } = setUp(pending);

    await expect(useCase.execute({ organizationId, uploadId, signal })).resolves.toEqual({
      content,
    });
    expect(events).toEqual(['begin', 'commit', 'copy', 'complete', 'commit']);
    expect(promote).toHaveBeenCalledExactlyOnceWith(target, signal);
    expect(open).toHaveBeenCalledExactlyOnceWith({ ...target, etag }, signal);
  });

  it('streams a published copy without promoting again', async () => {
    const { useCase, promote, open, events } = setUp(pending.store(), etag);

    await useCase.execute({ organizationId, uploadId, signal });
    expect(promote).not.toHaveBeenCalled();
    expect(events).toEqual(['commit']);
    expect(open).toHaveBeenCalledExactlyOnceWith({ ...target, etag }, signal);
  });

  it('answers not found for an unknown, deleted or expired source without touching storage', async () => {
    const unknown = setUp(null);
    expect(await reason(unknown.useCase.execute({ organizationId, uploadId, signal }))).toBe(
      'not-found',
    );
    const deleted = setUp(pending.delete(now));
    expect(await reason(deleted.useCase.execute({ organizationId, uploadId, signal }))).toBe(
      'not-found',
    );
    const expired = setUp(pending.store(), etag);
    expired.clock.now.mockReturnValue(new Date('2026-11-22T13:05:00.000Z'));
    expect(await reason(expired.useCase.execute({ organizationId, uploadId, signal }))).toBe(
      'not-found',
    );
    for (const { promote, open } of [unknown, deleted, expired]) {
      expect(promote).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    }
  });

  it('ends a promotion that published nothing and tells why', async () => {
    for (const [status, expected] of [
      ['missing', 'upload-not-ready'],
      ['mismatch', 'upload-metadata-mismatch'],
    ] as const) {
      const { useCase, promote, events, open } = setUp(pending);
      promote.mockResolvedValueOnce({ status });

      expect(await reason(useCase.execute({ organizationId, uploadId, signal }))).toBe(expected);
      expect(events).toEqual(['begin', 'commit', 'abandon', 'commit']);
      expect(open).not.toHaveBeenCalled();
    }
  });

  it('keeps an ambiguous promotion recorded for the cleanup to wait on', async () => {
    const { useCase, promote, events } = setUp(pending);
    promote.mockRejectedValueOnce(new ImportSourceUnavailable());

    await expect(useCase.execute({ organizationId, uploadId, signal })).rejects.toBeInstanceOf(
      ImportSourceUnavailable,
    );
    expect(events).toEqual(['begin', 'commit']);
  });

  it('publishes nothing for a source deleted during its copy', async () => {
    const { useCase, promote, events, deleteRow, open } = setUp(pending);
    promote.mockImplementationOnce(() => {
      deleteRow();
      return Promise.resolve({ status: 'stored', etag });
    });

    expect(await reason(useCase.execute({ organizationId, uploadId, signal }))).toBe('not-found');
    expect(events).toEqual(['begin', 'commit']);
    expect(open).not.toHaveBeenCalled();
  });
});
