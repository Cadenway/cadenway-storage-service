import { describe, expect, it, vi } from 'vitest';

import type { ImportSourceTransaction } from '../../../../models/source/import-source-transaction.model.js';
import type { ImportSourceObjects } from '../../../../ports/outbound/object-storage/source/import-source-objects.port.js';
import type { ImportSourceUnitOfWork } from '../../../../ports/outbound/transactions/source/import-source-unit-of-work.port.js';
import { FenceOrganizationImportSources } from '../fence-organization-import-sources/fence-organization-import-sources.use-case.js';
import { EraseOrganizationImportSources } from './erase-organization-import-sources.use-case.js';

const organizationId = '01938f6e-6d1a-7c3e-9a51-2f0c4b8d7e10';
const now = new Date('2026-11-20T14:00:00.000Z');

function unused(): Promise<never> {
  return Promise.reject(new Error('unused'));
}

function setUp() {
  const promotionInFlight = vi.fn<ImportSourceTransaction['promotionInFlight']>();
  const forget = vi.fn<ImportSourceTransaction['forgetOrganizationSources']>();
  const fence = vi.fn<ImportSourceTransaction['fenceOrganization']>().mockResolvedValue();
  const store: ImportSourceTransaction = {
    find: unused,
    lock: unused,
    readCapability: unused,
    isOrganizationFenced: unused,
    insert: unused,
    insertTombstone: unused,
    save: unused,
    claimPromotion: unused,
    completePromotion: unused,
    releasePromotion: unused,
    fenceOrganization: fence,
    promotionInFlight,
    forgetOrganizationSources: forget,
  };
  const work: ImportSourceUnitOfWork = {
    run: (scope, run) => {
      expect(scope).toBe(organizationId);
      return run(store);
    },
  };
  const eraseOrganization = vi.fn<ImportSourceObjects['eraseOrganization']>();
  const objects: ImportSourceObjects = {
    verifyErasureAccess: () => Promise.resolve(),
    sign: unused,
    promote: unused,
    open: unused,
    erase: unused,
    eraseOrganization,
  };
  return {
    erase: new EraseOrganizationImportSources(work, objects),
    fenceUseCase: new FenceOrganizationImportSources(work, {
      now: () => now,
      sleep: () => Promise.resolve(),
    }),
    promotionInFlight,
    forget,
    fence,
    eraseOrganization,
  };
}

describe('EraseOrganizationImportSources', () => {
  const signal = new AbortController().signal;

  it('waits for a promotion that may still write a copy before erasing anything', async () => {
    const { erase, promotionInFlight, eraseOrganization, forget } = setUp();
    promotionInFlight.mockResolvedValue(true);

    await expect(erase.execute({ organizationId, signal })).resolves.toEqual({ done: false });
    expect(eraseOrganization).not.toHaveBeenCalled();
    expect(forget).not.toHaveBeenCalled();
  });

  it('erases both prefixes page by page before forgetting the sources', async () => {
    const { erase, promotionInFlight, eraseOrganization, forget } = setUp();
    promotionInFlight.mockResolvedValue(false);
    eraseOrganization.mockResolvedValueOnce(false).mockResolvedValue(true);
    forget.mockResolvedValueOnce(100).mockResolvedValueOnce(3).mockResolvedValue(0);

    const steps: boolean[] = [];
    for (let step = 0; step < 4; step += 1) {
      steps.push((await erase.execute({ organizationId, signal })).done);
    }
    expect(steps).toEqual([false, false, false, true]);
    expect(eraseOrganization).toHaveBeenCalledWith(organizationId, signal);
    expect(forget).toHaveBeenCalledTimes(3);
    expect(forget).toHaveBeenCalledWith(100);
  });

  it('fences the organization and schedules the erasure of its objects ten minutes later', async () => {
    const { fenceUseCase, fence } = setUp();

    await fenceUseCase.execute({ organizationId });
    expect(fence).toHaveBeenCalledExactlyOnceWith(now, new Date('2026-11-20T14:10:00.000Z'));
  });
});
