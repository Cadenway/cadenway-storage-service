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

/** One row with a single-owner promotion claim, as the repository keeps it. */
function setUp(initial: ImportSource | null, storedEtag: string | null = null) {
  const state = {
    row: initial,
    storedEtag,
    owner: null as string | null,
    tokens: 0,
  };
  const events: string[] = [];
  const store: ImportSourceTransaction = {
    find: unused,
    lock: () =>
      Promise.resolve(
        state.row === null ? null : { source: state.row, storedEtag: state.storedEtag },
      ),
    readCapability: unused,
    isOrganizationFenced: unused,
    insert: unused,
    insertTombstone: unused,
    save: unused,
    claimPromotion: () => {
      if (state.owner !== null) {
        events.push('busy');
        return Promise.resolve(null);
      }
      state.tokens += 1;
      state.owner = `token-${String(state.tokens)}`;
      events.push(`claim ${state.owner}`);
      return Promise.resolve(state.owner);
    },
    completePromotion: (source, token, tag) => {
      if (state.owner !== token) return Promise.resolve(false);
      events.push(`complete ${token}`);
      state.row = source;
      state.storedEtag = tag;
      state.owner = null;
      return Promise.resolve(true);
    },
    releasePromotion: (_uploadId, token) => {
      if (state.owner === token) {
        events.push(`release ${token}`);
        state.owner = null;
      }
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
    verifyErasureAccess: () => Promise.resolve(),
    sign: unused,
    promote,
    open,
    erase: unused,
    eraseOrganization: unused,
  };
  let elapsed = 0;
  const clock = {
    now: vi.fn(() => new Date(now.getTime() + elapsed)),
    sleep: vi.fn((ms: number) => {
      elapsed += ms;
      return Promise.resolve();
    }),
  };
  return {
    useCase: new ReadImportSource(work, objects, clock),
    promote,
    open,
    events,
    clock,
    state,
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

  it('claims the promotion before the copy and publishes the copy before streaming it', async () => {
    const { useCase, promote, open, events } = setUp(pending);

    await expect(useCase.execute({ organizationId, uploadId, signal })).resolves.toEqual({
      content,
    });
    expect(events).toEqual(['claim token-1', 'commit', 'copy', 'complete token-1', 'commit']);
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

  it('waits for another live promotion and streams the copy it published', async () => {
    const { useCase, promote, events, state, clock } = setUp(pending);
    state.owner = 'other-reader';
    clock.sleep.mockImplementationOnce(() => {
      state.owner = null;
      state.row = pending.store();
      state.storedEtag = etag;
      return Promise.resolve();
    });

    await useCase.execute({ organizationId, uploadId, signal });
    expect(promote).not.toHaveBeenCalled();
    expect(events).toEqual(['busy', 'commit', 'commit']);
  });

  it('answers unavailable when another promotion is still live after 20 seconds', async () => {
    const { useCase, promote, state, clock } = setUp(pending);
    state.owner = 'other-reader';

    await expect(useCase.execute({ organizationId, uploadId, signal })).rejects.toBeInstanceOf(
      ImportSourceUnavailable,
    );
    expect(promote).not.toHaveBeenCalled();
    expect(clock.sleep).toHaveBeenCalledTimes(80);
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

  it('releases its own promotion once nothing was published and tells why', async () => {
    for (const [status, expected] of [
      ['missing', 'upload-not-ready'],
      ['mismatch', 'upload-metadata-mismatch'],
    ] as const) {
      const { useCase, promote, events, open, state } = setUp(pending);
      promote.mockResolvedValueOnce({ status });

      expect(await reason(useCase.execute({ organizationId, uploadId, signal }))).toBe(expected);
      expect(events).toEqual(['claim token-1', 'commit', 'release token-1', 'commit']);
      expect(state.owner).toBeNull();
      expect(open).not.toHaveBeenCalled();
    }
  });

  it('keeps an ambiguous promotion claimed for the cleanup to wait on', async () => {
    const { useCase, promote, events, state } = setUp(pending);
    promote.mockRejectedValueOnce(new ImportSourceUnavailable());

    await expect(useCase.execute({ organizationId, uploadId, signal })).rejects.toBeInstanceOf(
      ImportSourceUnavailable,
    );
    expect(events).toEqual(['claim token-1', 'commit']);
    expect(state.owner).toBe('token-1');
  });

  it('releases its promotion and publishes nothing for a source deleted during the copy', async () => {
    const { useCase, promote, events, state, open } = setUp(pending);
    promote.mockImplementationOnce(() => {
      if (state.row !== null) state.row = state.row.delete(now);
      return Promise.resolve({ status: 'stored', etag });
    });

    expect(await reason(useCase.execute({ organizationId, uploadId, signal }))).toBe('not-found');
    expect(events).toEqual(['claim token-1', 'commit', 'release token-1', 'commit']);
    expect(state.storedEtag).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it('never completes a promotion another owner took over after its lease', async () => {
    const { useCase, promote, state, events } = setUp(pending);
    promote.mockImplementationOnce(() => {
      // The lease passed and a second read took the promotion over and published its copy.
      state.owner = null;
      state.row = pending.store();
      state.storedEtag = '"published-by-the-other-reader"';
      return Promise.resolve({ status: 'stored', etag });
    });

    await useCase.execute({ organizationId, uploadId, signal });
    expect(events).not.toContain('complete token-1');
    expect(state.storedEtag).toBe('"published-by-the-other-reader"');
  });
});
