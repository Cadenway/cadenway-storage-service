import { describe, expect, it, vi } from 'vitest';

import type { BillingEntitlementAnswer } from '../../../../models/billing/billing-entitlement-answer.model.js';
import type { ApplyStorageEntitlementInput } from '../apply-storage-entitlement/apply-storage-entitlement.input.js';
import type { ApplyStorageEntitlementOutput } from '../apply-storage-entitlement/apply-storage-entitlement.output.js';
import { ReconcileStorageEntitlements } from './reconcile-storage-entitlements.use-case.js';

/** Organization ids in ascending order. */
const ids = (count: number, from = 0): string[] =>
  Array.from(
    { length: count },
    (_, index) => `0190f1c0-a3c2-7000-8000-${String(from + index).padStart(12, '0')}`,
  );

/** A projection of `organizations`, paged as PostgreSQL would. */
function directory(organizations: readonly string[]) {
  return {
    listProjectedOrganizations: vi.fn((after: string | null, limit: number) =>
      Promise.resolve(organizations.filter((id) => after === null || id > after).slice(0, limit)),
    ),
  };
}

const team = (version: number): BillingEntitlementAnswer => ({
  snapshot: { version, plan: 'team', seatLimit: 18, limitBytes: 100_000_000_000n },
  failure: null,
});

const input = {
  signal: new AbortController().signal,
  inOrganization: <T>(_organizationId: string, work: () => Promise<T>): Promise<T> => work(),
};

describe('ReconcileStorageEntitlements', () => {
  it('applies the snapshots Billing answers and passes failures over by id', async () => {
    const [atelier, lumen, studio, minuit] = ids(4);
    const answers = new Map<string, BillingEntitlementAnswer>([
      [atelier ?? '', team(3)],
      [lumen ?? '', { snapshot: null, failure: 'unavailable' }],
      [studio ?? '', team(2)],
      [minuit ?? '', team(5)],
    ]);
    const decisions = new Map<string, ApplyStorageEntitlementOutput | Error>([
      [atelier ?? '', 'applied'],
      [studio ?? '', 'stale'],
      [minuit ?? '', new Error('lock timeout')],
    ]);
    const apply = vi.fn((applied: ApplyStorageEntitlementInput) => {
      const decision = decisions.get(applied.organizationId) ?? 'unchanged';
      return decision instanceof Error ? Promise.reject(decision) : Promise.resolve(decision);
    });
    const reconcile = new ReconcileStorageEntitlements(
      directory([atelier ?? '', lumen ?? '', studio ?? '', minuit ?? '']),
      { find: (id) => Promise.resolve(answers.get(id) ?? team(1)) },
      { execute: apply },
    );

    await expect(reconcile.execute(input)).resolves.toEqual({
      visited: 4,
      applied: 1,
      failedOrganizationIds: [lumen, minuit],
      anomalousOrganizationIds: [],
    });
    expect(apply).toHaveBeenCalledWith({
      organizationId: atelier,
      version: 3,
      plan: 'team',
      seatLimit: 18,
      limitBytes: 100_000_000_000n,
    });
    expect(apply).toHaveBeenCalledTimes(3);
  });

  it('reports a conflicting or decreasing snapshot as an anomaly', async () => {
    const [atelier, lumen] = ids(2);
    const decisions: readonly ApplyStorageEntitlementOutput[] = ['conflict', 'decrease'];
    let call = 0;
    const reconcile = new ReconcileStorageEntitlements(
      directory([atelier ?? '', lumen ?? '']),
      { find: () => Promise.resolve(team(4)) },
      { execute: () => Promise.resolve(decisions[call++] ?? 'unchanged') },
    );

    await expect(reconcile.execute(input)).resolves.toMatchObject({
      anomalousOrganizationIds: [atelier, lumen],
      failedOrganizationIds: [],
    });
  });

  it('visits at most 200 organizations a run, continues after them, then wraps to the first', async () => {
    const organizations = ids(250);
    const visits: string[] = [];
    const reconcile = new ReconcileStorageEntitlements(
      directory(organizations),
      {
        find: (id) => {
          visits.push(id);
          return Promise.resolve(team(1));
        },
      },
      { execute: () => Promise.resolve('unchanged') },
    );

    await expect(reconcile.execute(input)).resolves.toMatchObject({ visited: 200 });
    await expect(reconcile.execute(input)).resolves.toMatchObject({ visited: 50 });
    await expect(reconcile.execute(input)).resolves.toMatchObject({ visited: 200 });

    expect(visits.slice(0, 250)).toEqual(organizations);
    expect(visits.slice(250)).toEqual(organizations.slice(0, 200));
  });

  it('stops between organizations once the job is aborted', async () => {
    const controller = new AbortController();
    const reconcile = new ReconcileStorageEntitlements(
      directory(ids(3)),
      {
        find: () => {
          controller.abort();
          return Promise.resolve(team(1));
        },
      },
      { execute: () => Promise.resolve('unchanged') },
    );

    await expect(reconcile.execute({ ...input, signal: controller.signal })).rejects.toBeDefined();
  });
});
