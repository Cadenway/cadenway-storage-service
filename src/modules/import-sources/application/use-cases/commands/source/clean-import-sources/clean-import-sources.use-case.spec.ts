import { describe, expect, it, vi } from 'vitest';

import type { ImportSourceCleanupLease } from '../../../../models/source/import-source-cleanup-lease.model.js';
import type { ImportSourceObjects } from '../../../../ports/outbound/object-storage/source/import-source-objects.port.js';
import type { ImportSourceCleanup } from '../../../../ports/outbound/persistence/source/import-source-cleanup.port.js';
import { CleanImportSources } from './clean-import-sources.use-case.js';

const organizationId = '01938f6e-6d1a-7c3e-9a51-2f0c4b8d7e10';

function lease(index: number): ImportSourceCleanupLease {
  return {
    organizationId,
    uploadId: `019a7010-4b5c-7d6e-8f7a-${index.toString(16).padStart(12, '0')}`,
    leasedUntil: new Date('2026-11-22T14:10:00.000Z'),
  };
}

function setUp(pages: readonly (readonly ImportSourceCleanupLease[])[]) {
  const claim = vi.fn<ImportSourceCleanup['claim']>();
  for (const page of pages) claim.mockResolvedValueOnce(page);
  claim.mockResolvedValue([]);
  const forget = vi.fn<ImportSourceCleanup['forget']>().mockResolvedValue(true);
  const erase = vi.fn<ImportSourceObjects['erase']>().mockResolvedValue(undefined);
  const objects: ImportSourceObjects = {
    verifyErasureAccess: () => Promise.resolve(),
    sign: () => Promise.reject(new Error('unused')),
    promote: () => Promise.reject(new Error('unused')),
    open: () => Promise.reject(new Error('unused')),
    erase,
    eraseOrganization: () => Promise.reject(new Error('unused')),
  };
  return { useCase: new CleanImportSources({ claim, forget }, objects), claim, forget, erase };
}

describe('CleanImportSources', () => {
  const signal = new AbortController().signal;

  it('erases each due source before forgetting it, with a five-minute lease', async () => {
    const due = [lease(1), lease(2)];
    const { useCase, claim, forget, erase } = setUp([due]);

    await expect(useCase.execute({ signal })).resolves.toEqual({ erased: 2, failures: 0 });
    expect(claim).toHaveBeenCalledExactlyOnceWith(20, 300_000);
    expect(erase.mock.calls.map(([target]) => target)).toEqual(
      due.map(({ uploadId }) => ({ organizationId, uploadId })),
    );
    expect(forget.mock.calls.map(([claimed]) => claimed)).toEqual(due);
    expect(erase.mock.invocationCallOrder[0]).toBeLessThan(forget.mock.invocationCallOrder[0] ?? 0);
  });

  it('keeps a source whose erasure failed for a later claim and continues with the others', async () => {
    const { useCase, forget, erase } = setUp([[lease(1), lease(2)]]);
    erase.mockRejectedValueOnce(new Error('unavailable'));

    await expect(useCase.execute({ signal })).resolves.toEqual({ erased: 1, failures: 1 });
    expect(forget).toHaveBeenCalledExactlyOnceWith(lease(2));
  });

  it('does not count a source a deletion moved since the claim', async () => {
    const { useCase, forget } = setUp([[lease(1)]]);
    forget.mockResolvedValueOnce(false);

    await expect(useCase.execute({ signal })).resolves.toEqual({ erased: 0, failures: 0 });
  });

  it('claims further full batches, at most ten per run', async () => {
    const full = Array.from({ length: 20 }, (_, index) => lease(index));
    const { useCase, claim } = setUp(Array.from({ length: 12 }, () => full));

    await expect(useCase.execute({ signal })).resolves.toEqual({ erased: 200, failures: 0 });
    expect(claim).toHaveBeenCalledTimes(10);
  });
});
