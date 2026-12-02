import { describe, expect, it, vi } from 'vitest';

import type { ImportSource } from '../../../../../domain/aggregates/source/import-source.aggregate.js';
import { ImportSourceError } from '../../../../../domain/errors/source/import-source.error.js';
import type { ImportSourceCapability } from '../../../../models/source/import-source-capability.model.js';
import type { ImportSourceTransaction } from '../../../../models/source/import-source-transaction.model.js';
import type { ImportSourceObjects } from '../../../../ports/outbound/object-storage/source/import-source-objects.port.js';
import type { ImportSourceUnitOfWork } from '../../../../ports/outbound/transactions/source/import-source-unit-of-work.port.js';
import type { SignImportSourceTransferInput } from './sign-import-source-transfer.input.js';
import { SignImportSourceTransfer } from './sign-import-source-transfer.use-case.js';

const now = new Date('2026-11-20T14:00:00.250Z');
const input: SignImportSourceTransferInput = {
  organizationId: '01938f6e-6d1a-7c3e-9a51-2f0c4b8d7e10',
  uploadId: '019a7010-4b5c-7d6e-8f7a-9b0c1d2e3f50',
  uploaderUserId: '01938f6e-8a42-7d5b-b2c9-5e1f3a6d9c24',
  fileName: 'atelier-nord.json',
  contentType: 'application/json',
  sizeBytes: 2_457_600,
  expiresAt: new Date('2026-11-20T14:05:00.000Z'),
};

function capability(expiresAt = '2026-11-20T14:05:00.000Z'): ImportSourceCapability {
  return {
    uploadId: input.uploadId,
    method: 'POST',
    url: 'https://files.example.test/cadenway',
    fields: { key: 'import-sources/staging/fixture', Policy: 'fixture' },
    expiresAt,
  };
}

/** One organization's rows, with the original response kept next to each source. */
function fakeStore(): {
  readonly store: ImportSourceTransaction;
  readonly rows: Map<string, { source: ImportSource; capability: ImportSourceCapability }>;
} {
  const rows = new Map<string, { source: ImportSource; capability: ImportSourceCapability }>();
  const store: ImportSourceTransaction = {
    find: (uploadId) => Promise.resolve(rows.get(uploadId)?.source ?? null),
    lock: (uploadId) => Promise.resolve(rows.get(uploadId)?.source ?? null),
    readCapability: (source) => {
      const row = rows.get(source.snapshot.uploadId);
      return row === undefined
        ? Promise.reject(new Error('missing'))
        : Promise.resolve(row.capability);
    },
    insert: (source, signed) => {
      if (rows.has(source.snapshot.uploadId)) return Promise.resolve(false);
      rows.set(source.snapshot.uploadId, { source, capability: signed });
      return Promise.resolve(true);
    },
    save: (source) => {
      const row = rows.get(source.snapshot.uploadId);
      if (row !== undefined) row.source = source;
      return Promise.resolve();
    },
  };
  return { store, rows };
}

function setUp(signed = capability()) {
  const { store, rows } = fakeStore();
  const work: ImportSourceUnitOfWork = {
    run: (organizationId, run) => {
      expect(organizationId).toBe(input.organizationId);
      return run(store);
    },
  };
  const sign = vi.fn<ImportSourceObjects['sign']>().mockResolvedValue(signed);
  const objects: ImportSourceObjects = {
    sign,
    open: () => Promise.reject(new Error('unused')),
    erase: () => Promise.reject(new Error('unused')),
  };
  const clock = { now: vi.fn(() => now) };
  return { useCase: new SignImportSourceTransfer(work, objects, clock), sign, rows, clock, store };
}

async function reason(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof ImportSourceError) return error.reason;
    throw error;
  }
  throw new Error('The operation was not refused.');
}

describe('SignImportSourceTransfer', () => {
  it('signs the declared staging transfer once and records a source due 48 hours later', async () => {
    const { useCase, sign, rows } = setUp();

    await expect(useCase.execute(input)).resolves.toEqual({ capability: capability() });

    expect(sign).toHaveBeenCalledExactlyOnceWith(
      {
        organizationId: input.organizationId,
        uploadId: input.uploadId,
        contentType: input.contentType,
        sizeBytes: input.sizeBytes,
        expiresAt: input.expiresAt,
        now,
      },
      undefined,
    );
    expect(rows.get(input.uploadId)?.source.snapshot).toMatchObject({
      status: 'pending',
      transferExpiresAt: new Date('2026-11-20T14:05:00.000Z'),
      cleanupAfter: new Date('2026-11-22T14:05:00.000Z'),
    });
  });

  it('replays the original response and expiry without signing again, even after expiry', async () => {
    const { useCase, sign, clock } = setUp();
    await useCase.execute(input);
    clock.now.mockReturnValue(new Date('2026-11-20T15:00:00.000Z'));

    await expect(useCase.execute(input)).resolves.toEqual({ capability: capability() });
    expect(sign).toHaveBeenCalledOnce();
  });

  it('answers key reuse for another declaration or uploader of the same upload id', async () => {
    const { useCase } = setUp();
    await useCase.execute(input);

    expect(await reason(useCase.execute({ ...input, sizeBytes: 2_457_601 }))).toBe('key-reused');
    expect(
      await reason(
        useCase.execute({ ...input, uploaderUserId: '01938f6e-0000-7000-8000-000000000003' }),
      ),
    ).toBe('key-reused');
  });

  it('refuses a first signing after the reservation expired and any signing after deletion', async () => {
    const expired = setUp();
    expired.clock.now.mockReturnValue(input.expiresAt);
    expect(await reason(expired.useCase.execute(input))).toBe('upload-expired');
    expect(expired.sign).not.toHaveBeenCalled();

    const deleted = setUp();
    await deleted.useCase.execute(input);
    const row = deleted.rows.get(input.uploadId);
    if (row === undefined) throw new Error('The source was not recorded.');
    row.source = row.source.delete(now);
    expect(await reason(deleted.useCase.execute(input))).toBe('upload-expired');
  });

  it('refuses unsupported pairings before signing', async () => {
    const { useCase, sign } = setUp();

    expect(await reason(useCase.execute({ ...input, fileName: 'atelier-nord.csv' }))).toBe(
      'unsupported-type',
    );
    expect(sign).not.toHaveBeenCalled();
  });

  it('replays the winner when a concurrent equivalent signing inserted first', async () => {
    const { useCase, store, rows } = setUp(capability('2026-11-20T14:04:59.000Z'));
    const winner = capability('2026-11-20T14:05:00.000Z');
    const insert = store.insert.bind(store);
    store.insert = async (source) => {
      await insert(source, winner);
      return false;
    };

    await expect(useCase.execute(input)).resolves.toEqual({ capability: winner });
    expect(rows.get(input.uploadId)?.capability).toEqual(winner);
  });
});
