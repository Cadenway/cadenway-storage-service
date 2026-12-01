import type { Job } from '@cadenway/nest-jobs/runtime';
import { describe, expect, it, vi } from 'vitest';

import type { ReconcileStorageEntitlementsInput } from '../../../../application/use-cases/commands/attachment/reconcile-storage-entitlements/reconcile-storage-entitlements.input.js';
import { ReconcileStorageEntitlementsHandler } from './reconcile-storage-entitlements.handler.js';

const QUEUE = 'storage.reconcile-storage-entitlements';

/** The scheduler and worker ports of the kit, recorded. */
function runtime() {
  const scheduler = {
    schedule: vi.fn(() => Promise.resolve()),
    unschedule: vi.fn(() => Promise.resolve()),
  };
  const workers = { work: vi.fn(() => Promise.resolve()) };
  return {
    scheduler,
    workers,
    handler: (enabled: boolean, execute = vi.fn(), budgetMs?: number) =>
      new ReconcileStorageEntitlementsHandler(
        workers,
        scheduler,
        { execute },
        QUEUE,
        enabled,
        budgetMs,
      ),
  };
}

const outcome = {
  visited: 0,
  applied: 0,
  failedOrganizationIds: [],
  anomalousOrganizationIds: [],
  interrupted: false,
  contended: false,
  unauthorized: false,
  outage: false,
};

describe('ReconcileStorageEntitlementsHandler', () => {
  it('schedules every ten minutes and registers the worker while enabled', async () => {
    const { scheduler, workers, handler } = runtime();

    await handler(true).onApplicationBootstrap();

    expect(scheduler.schedule).toHaveBeenCalledWith(QUEUE, '*/10 * * * *', {
      key: 'ten-minutes',
      timeZone: 'UTC',
    });
    expect(scheduler.unschedule).not.toHaveBeenCalled();
    expect(workers.work).toHaveBeenCalledWith(QUEUE, expect.any(Function));
  });

  it('removes the persisted schedule and registers no worker while disabled', async () => {
    const { scheduler, workers, handler } = runtime();

    await handler(false).onApplicationBootstrap();

    expect(scheduler.unschedule).toHaveBeenCalledWith(QUEUE, { key: 'ten-minutes' });
    expect(scheduler.schedule).not.toHaveBeenCalled();
    expect(workers.work).not.toHaveBeenCalled();
  });

  it('gives a run a deadline inside the job expiry and refuses a tenant job', async () => {
    const signals: AbortSignal[] = [];
    const execute = vi.fn((input: ReconcileStorageEntitlementsInput) => {
      signals.push(input.signal);
      return Promise.resolve(outcome);
    });
    const { handler } = runtime();
    const job = { organizationId: null, signal: new AbortController().signal } as unknown as Job;

    await handler(true, execute, 20).handle(job);
    expect(signals[0]?.aborted).toBe(false);
    await vi.waitFor(() => {
      expect(signals[0]?.aborted).toBe(true);
    });

    await expect(handler(true, execute).handle({ ...job, organizationId: 'org' })).rejects.toThrow(
      'requires a system job',
    );
  });
});
