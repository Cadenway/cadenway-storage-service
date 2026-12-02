import { describe, expect, it, vi } from 'vitest';

import { ImportSource } from '../../../../../domain/aggregates/source/import-source.aggregate.js';
import { ImportSourceUnavailable } from '../../../../models/source/import-source-unavailable.model.js';
import type { ImportSourceTransaction } from '../../../../models/source/import-source-transaction.model.js';
import type { ImportSourceObjects } from '../../../../ports/outbound/object-storage/source/import-source-objects.port.js';
import type { ImportSourceUnitOfWork } from '../../../../ports/outbound/transactions/source/import-source-unit-of-work.port.js';
import { DeleteImportSource } from './delete-import-source.use-case.js';

const organizationId = '01938f6e-6d1a-7c3e-9a51-2f0c4b8d7e10';
const uploadId = '019a7010-4b5c-7d6e-8f7a-9b0c1d2e3f50';
const reservedAt = new Date('2026-11-20T14:00:00.000Z');
const deletedAt = new Date('2026-11-20T14:30:00.000Z');
const pending = ImportSource.reserve(
  {
    organizationId,
    uploadId,
    uploaderUserId: '01938f6e-8a42-7d5b-b2c9-5e1f3a6d9c24',
    fileName: 'atelier-nord.json',
    contentType: 'application/json',
    sizeBytes: 2_048,
    expiresAt: new Date('2026-11-20T14:05:00.000Z'),
  },
  new Date('2026-11-20T14:05:00.000Z'),
  reservedAt,
);

function unused(): Promise<never> {
  return Promise.reject(new Error('unused'));
}

/**
 * A single row, initially `source`. `signedConcurrently` makes the tombstone insertion lose to a
 * first signing that committed meanwhile.
 */
function setUp(source: ImportSource | null, signedConcurrently: ImportSource | null = null) {
  let row = source;
  const saved: ImportSource[] = [];
  const tombstones: ImportSource[] = [];
  const events: string[] = [];
  const store: ImportSourceTransaction = {
    find: unused,
    lock: () => Promise.resolve(row === null ? null : { source: row, storedEtag: null }),
    readCapability: unused,
    isOrganizationFenced: unused,
    insert: unused,
    insertTombstone: (tombstone) => {
      if (signedConcurrently !== null) {
        row = signedConcurrently;
        return Promise.resolve(false);
      }
      tombstones.push(tombstone);
      row = tombstone;
      return Promise.resolve(true);
    },
    save: (deleted) => {
      saved.push(deleted);
      row = deleted;
      return Promise.resolve();
    },
    claimPromotion: unused,
    completePromotion: unused,
    releasePromotion: unused,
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
  const erase = vi.fn<ImportSourceObjects['erase']>(() => {
    events.push('erase');
    return Promise.resolve();
  });
  const objects: ImportSourceObjects = {
    verifyErasureAccess: () => Promise.resolve(),
    sign: unused,
    promote: unused,
    open: unused,
    erase,
    eraseOrganization: unused,
  };
  const useCase = new DeleteImportSource(work, objects, {
    now: () => deletedAt,
    sleep: () => Promise.resolve(),
  });
  return { useCase, saved, tombstones, erase, events };
}

describe('DeleteImportSource', () => {
  const signal = new AbortController().signal;

  it('commits the fence before erasing both objects of the source', async () => {
    const { useCase, saved, erase, events } = setUp(pending);

    await expect(useCase.execute({ organizationId, uploadId, signal })).resolves.toEqual({
      found: true,
    });
    expect(saved.map(({ snapshot }) => [snapshot.status, snapshot.cleanupAfter])).toEqual([
      ['deleted', deletedAt],
    ]);
    expect(erase).toHaveBeenCalledExactlyOnceWith({ organizationId, uploadId }, signal);
    expect(events).toEqual(['commit', 'erase']);
  });

  it('erases again on a repeat without saving an already deleted source', async () => {
    const { useCase, saved, erase } = setUp(pending.delete(deletedAt));

    await useCase.execute({ organizationId, uploadId, signal });
    expect(saved).toHaveLength(0);
    expect(erase).toHaveBeenCalledOnce();
  });

  it('leaves a tombstone for an upload id never signed, without calling object storage', async () => {
    const { useCase, tombstones, erase } = setUp(null);

    await expect(useCase.execute({ organizationId, uploadId, signal })).resolves.toEqual({
      found: false,
    });
    expect(tombstones.map(({ snapshot }) => snapshot)).toEqual([
      {
        organizationId,
        uploadId,
        status: 'deleted',
        file: null,
        cleanupAfter: new Date('2026-11-22T14:30:00.000Z'),
      },
    ]);
    expect(erase).not.toHaveBeenCalled();
  });

  it('fences a first signing that committed while the tombstone waited for it', async () => {
    const { useCase, saved, tombstones, erase } = setUp(null, pending);

    await expect(useCase.execute({ organizationId, uploadId, signal })).resolves.toEqual({
      found: true,
    });
    expect(tombstones).toHaveLength(0);
    expect(saved.map(({ snapshot }) => snapshot.status)).toEqual(['deleted']);
    expect(erase).toHaveBeenCalledOnce();
  });

  it('keeps the committed fence when the erasure fails so that the caller retries', async () => {
    const { useCase, saved, erase } = setUp(pending);
    erase.mockRejectedValueOnce(new ImportSourceUnavailable());

    await expect(useCase.execute({ organizationId, uploadId, signal })).rejects.toBeInstanceOf(
      ImportSourceUnavailable,
    );
    expect(saved).toHaveLength(1);
  });
});
