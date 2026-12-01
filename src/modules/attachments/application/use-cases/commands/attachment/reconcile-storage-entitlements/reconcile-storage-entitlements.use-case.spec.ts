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

/** A directory of `organizations`, paged as PostgreSQL would. */
function directory(organizations: readonly string[]) {
  return {
    listOrganizations: vi.fn((after: string | null, limit: number) =>
      Promise.resolve(organizations.filter((id) => after === null || id > after).slice(0, limit)),
    ),
  };
}

const team = (version: number): BillingEntitlementAnswer => ({
  snapshot: { version, plan: 'team', seatLimit: 18, limitBytes: 100_000_000_000n },
  failure: null,
});

const unavailable: BillingEntitlementAnswer = { snapshot: null, failure: 'unavailable' };

const unchanged = (): Promise<ApplyStorageEntitlementOutput> => Promise.resolve('unchanged');

/** A fresh run input. */
const input = (signal: AbortSignal = new AbortController().signal) => ({
  signal,
  inOrganization: <T>(_organizationId: string, work: () => Promise<T>): Promise<T> => work(),
});

describe('ReconcileStorageEntitlements', () => {
  it('applies the snapshots Billing answers and passes failures over by id', async () => {
    const [atelier = '', lumen = '', studio = '', minuit = ''] = ids(4);
    const answers = new Map<string, BillingEntitlementAnswer>([
      [atelier, team(3)],
      [lumen, unavailable],
      [studio, team(2)],
      [minuit, team(5)],
    ]);
    const decisions = new Map<string, ApplyStorageEntitlementOutput | Error>([
      [atelier, 'applied'],
      [studio, 'stale'],
      [minuit, new Error('lock timeout')],
    ]);
    const apply = vi.fn((applied: ApplyStorageEntitlementInput) => {
      const decision = decisions.get(applied.organizationId) ?? 'unchanged';
      return decision instanceof Error ? Promise.reject(decision) : Promise.resolve(decision);
    });
    const reconcile = new ReconcileStorageEntitlements(
      directory([atelier, lumen, studio, minuit]),
      { find: (id) => Promise.resolve(answers.get(id) ?? team(1)) },
      { execute: apply },
    );

    await expect(reconcile.execute(input())).resolves.toEqual({
      visited: 4,
      applied: 1,
      failedOrganizationIds: [lumen, minuit],
      anomalousOrganizationIds: [],
      interrupted: false,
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

    await expect(reconcile.execute(input())).resolves.toMatchObject({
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
      { execute: unchanged },
    );

    await expect(reconcile.execute(input())).resolves.toMatchObject({ visited: 200 });
    await expect(reconcile.execute(input())).resolves.toMatchObject({ visited: 50 });
    await expect(reconcile.execute(input())).resolves.toMatchObject({ visited: 200 });

    expect(visits.slice(0, 250)).toEqual(organizations);
    expect(visits.slice(250)).toEqual(organizations.slice(0, 200));
  });

  it('retries a failed organization first in the next three runs, then leaves it to the cursor', async () => {
    const [atelier = '', lumen = '', studio = ''] = ids(3);
    const visits: string[] = [];
    const reconcile = new ReconcileStorageEntitlements(
      directory([atelier, lumen, studio]),
      {
        find: (id) => {
          visits.push(id);
          return Promise.resolve(id === lumen ? unavailable : team(1));
        },
      },
      { execute: unchanged },
    );

    // Run 1 visits all three; lumen fails. Runs 2 to 4 retry lumen first, then the cursor, which
    // wrapped, skips the pending retry.
    for (let run = 0; run < 4; run += 1) await reconcile.execute(input());

    expect(visits).toEqual([
      atelier,
      lumen,
      studio,
      lumen,
      atelier,
      studio,
      lumen,
      atelier,
      studio,
      lumen,
      atelier,
      studio,
    ]);
    // Its retries used up, lumen is visited again by the cursor only.
    visits.length = 0;
    await reconcile.execute(input());
    expect(visits).toEqual([atelier, lumen, studio]);
  });

  it('stops at its deadline, aborting the Billing call, and keeps the cursor before the interrupted organization', async () => {
    const [atelier = '', lumen = '', studio = ''] = ids(3);
    const visits: string[] = [];
    let deadline = new AbortController();
    const reconcile = new ReconcileStorageEntitlements(
      directory([atelier, lumen, studio]),
      {
        find: (id, signal) => {
          visits.push(id);
          if (id === lumen && visits.length === 2) {
            // The deadline passes during this call, which the signal aborts.
            deadline.abort();
            expect(signal.aborted).toBe(true);
            return Promise.resolve(unavailable);
          }
          return Promise.resolve(team(1));
        },
      },
      { execute: unchanged },
    );

    await expect(reconcile.execute(input(deadline.signal))).resolves.toEqual({
      visited: 1,
      applied: 0,
      failedOrganizationIds: [],
      anomalousOrganizationIds: [],
      interrupted: true,
    });
    deadline = new AbortController();
    await expect(reconcile.execute(input(deadline.signal))).resolves.toMatchObject({
      visited: 2,
      interrupted: false,
    });
    expect(visits).toEqual([atelier, lumen, lumen, studio]);
  });
});
