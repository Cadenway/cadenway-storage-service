import { describe, expect, it, vi } from 'vitest';

import type { BillingEntitlementAnswer } from '../../../../models/billing/billing-entitlement-answer.model.js';
import type { EntitlementReconciliationState } from '../../../../models/billing/entitlement-reconciliation-state.model.js';
import type { BillingEntitlements } from '../../../../ports/outbound/billing/attachment/billing-entitlements.port.js';
import type { EntitlementReconciliationCursor } from '../../../../ports/outbound/persistence/attachment/entitlement-reconciliation-cursor.port.js';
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

/** The persisted state in memory, with one lease at a time. */
class MemoryCursor implements EntitlementReconciliationCursor {
  // #region Properties
  /** The persisted state. */
  public state: EntitlementReconciliationState = { after: null, retries: [] };

  /** The live lease, or `null`. */
  public lease: string | null = null;

  /** Leases granted so far. */
  private leases = 0;
  // #endregion

  // #region Methods
  /** Grants a lease when none is live. */
  public acquire() {
    if (this.lease !== null) return Promise.resolve(null);
    this.leases += 1;
    this.lease = `lease-${String(this.leases)}`;
    return Promise.resolve({ id: this.lease, state: this.state });
  }

  /** Saves under the live lease only. */
  public advance(leaseId: string, state: EntitlementReconciliationState) {
    if (leaseId !== this.lease) return Promise.resolve(false);
    this.state = state;
    return Promise.resolve(true);
  }

  /** Saves and ends the live lease, if it is this one. */
  public release(leaseId: string, state: EntitlementReconciliationState) {
    if (leaseId === this.lease) {
      this.state = state;
      this.lease = null;
    }
    return Promise.resolve();
  }
  // #endregion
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

/** A reconciliation over `organizations` whose Billing answers `find`. */
function reconciliation(
  organizations: readonly string[],
  find: BillingEntitlements['find'],
  execute: (
    input: ApplyStorageEntitlementInput,
  ) => Promise<ApplyStorageEntitlementOutput> = unchanged,
  cursor = new MemoryCursor(),
) {
  return {
    cursor,
    reconcile: new ReconcileStorageEntitlements(
      cursor,
      directory(organizations),
      { find },
      {
        execute,
      },
    ),
  };
}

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
    const { reconcile, cursor } = reconciliation(
      [atelier, lumen, studio, minuit],
      (id) => Promise.resolve(answers.get(id) ?? team(1)),
      apply,
    );

    await expect(reconcile.execute(input())).resolves.toEqual({
      visited: 4,
      applied: 1,
      failedOrganizationIds: [lumen, minuit],
      anomalousOrganizationIds: [],
      interrupted: false,
      contended: false,
      unauthorized: false,
      outage: false,
    });
    expect(apply).toHaveBeenCalledWith({
      organizationId: atelier,
      version: 3,
      plan: 'team',
      seatLimit: 18,
      limitBytes: 100_000_000_000n,
    });
    expect(cursor.state).toEqual({
      after: null,
      retries: [
        { organizationId: lumen, runsLeft: 3 },
        { organizationId: minuit, runsLeft: 3 },
      ],
    });
    expect(cursor.lease).toBeNull();
  });

  it('reports a conflicting or decreasing snapshot as an anomaly', async () => {
    const [atelier = '', lumen = ''] = ids(2);
    const decisions: readonly ApplyStorageEntitlementOutput[] = ['conflict', 'decrease'];
    let call = 0;
    const { reconcile } = reconciliation(
      [atelier, lumen],
      () => Promise.resolve(team(4)),
      () => Promise.resolve(decisions[call++] ?? 'unchanged'),
    );

    await expect(reconcile.execute(input())).resolves.toMatchObject({
      anomalousOrganizationIds: [atelier, lumen],
      failedOrganizationIds: [],
    });
  });

  it('visits at most 200 organizations a run, continues after them, then wraps to the first', async () => {
    const organizations = ids(250);
    const visits: string[] = [];
    const { reconcile } = reconciliation(organizations, (id) => {
      visits.push(id);
      return Promise.resolve(team(1));
    });

    await expect(reconcile.execute(input())).resolves.toMatchObject({ visited: 200 });
    await expect(reconcile.execute(input())).resolves.toMatchObject({ visited: 50 });
    await expect(reconcile.execute(input())).resolves.toMatchObject({ visited: 200 });

    expect(visits.slice(0, 250)).toEqual(organizations);
    expect(visits.slice(250)).toEqual(organizations.slice(0, 200));
  });

  it('retries a failed organization first in the next three runs, then leaves it to the cursor', async () => {
    const [atelier = '', lumen = '', studio = ''] = ids(3);
    const visits: string[] = [];
    const { reconcile } = reconciliation([atelier, lumen, studio], (id) => {
      visits.push(id);
      return Promise.resolve(id === lumen ? unavailable : team(1));
    });

    for (let run = 0; run < 4; run += 1) await reconcile.execute(input());

    expect(visits).toEqual([
      ...[atelier, lumen, studio],
      ...[lumen, atelier, studio],
      ...[lumen, atelier, studio],
      ...[lumen, atelier, studio],
    ]);
    visits.length = 0;
    await reconcile.execute(input());
    expect(visits).toEqual([atelier, lumen, studio]);
  });

  it('takes at most 20 retries a run and moves a retry that fails again to the back', async () => {
    const failing = ids(25);
    const [healthy = ''] = ids(1, 100);
    const visits: string[] = [];
    const { reconcile, cursor } = reconciliation([...failing, healthy], (id) => {
      visits.push(id);
      return Promise.resolve(id === healthy ? team(1) : unavailable);
    });

    await reconcile.execute(input());
    visits.length = 0;
    await expect(reconcile.execute(input())).resolves.toMatchObject({ visited: 21 });

    // The first 20 retries, then the cursor, which passes the pending ones by.
    expect(visits).toEqual([...failing.slice(0, 20), healthy]);
    expect(cursor.state.retries.map(({ organizationId }) => organizationId)).toEqual([
      ...failing.slice(20),
      ...failing.slice(0, 20),
    ]);
  });

  it('stops at its deadline, aborting the Billing call, and keeps the cursor before the interrupted organization', async () => {
    const [atelier = '', lumen = '', studio = ''] = ids(3);
    const visits: string[] = [];
    let deadline = new AbortController();
    const { reconcile, cursor } = reconciliation([atelier, lumen, studio], (id, signal) => {
      visits.push(id);
      if (id === lumen && visits.length === 2) {
        deadline.abort();
        expect(signal.aborted).toBe(true);
        return Promise.resolve(unavailable);
      }
      return Promise.resolve(team(1));
    });

    await expect(reconcile.execute(input(deadline.signal))).resolves.toMatchObject({
      visited: 1,
      failedOrganizationIds: [],
      interrupted: true,
    });
    expect(cursor.state).toEqual({ after: atelier, retries: [] });
    deadline = new AbortController();
    await expect(reconcile.execute(input(deadline.signal))).resolves.toMatchObject({
      visited: 2,
      interrupted: false,
    });
    expect(visits).toEqual([atelier, lumen, lumen, studio]);
  });

  it('does nothing while another worker holds the state, and stops once its lease is lost', async () => {
    const [atelier = '', lumen = ''] = ids(2);
    const cursor = new MemoryCursor();
    cursor.lease = 'other-worker';
    const find = vi.fn(() => Promise.resolve(team(1)));
    const { reconcile } = reconciliation([atelier, lumen], find, unchanged, cursor);

    await expect(reconcile.execute(input())).resolves.toMatchObject({
      visited: 0,
      contended: true,
    });
    expect(find).not.toHaveBeenCalled();

    cursor.lease = null;
    find.mockImplementationOnce(() => {
      // Another worker takes the state over after the lease expired.
      cursor.lease = 'other-worker';
      return Promise.resolve(team(1));
    });
    await expect(reconcile.execute(input())).resolves.toMatchObject({
      visited: 1,
      contended: true,
    });
    expect(find).toHaveBeenCalledTimes(1);
    expect(cursor.state).toEqual({ after: null, retries: [] });
  });

  it('stops at once when Billing refuses the token of Storage, without moving the cursor', async () => {
    const [atelier = '', lumen = ''] = ids(2);
    const find = vi.fn(() =>
      Promise.resolve<BillingEntitlementAnswer>({ snapshot: null, failure: 'unauthorized' }),
    );
    const { reconcile, cursor } = reconciliation([atelier, lumen], find);

    await expect(reconcile.execute(input())).resolves.toMatchObject({
      visited: 0,
      failedOrganizationIds: [],
      unauthorized: true,
    });
    expect(find).toHaveBeenCalledTimes(1);
    expect(cursor.state).toEqual({ after: null, retries: [] });
  });

  it('stops at an open breaker without passing the organization in hand nor charging its retry', async () => {
    const [atelier = '', lumen = '', studio = ''] = ids(3);
    const cursor = new MemoryCursor();
    cursor.state = { after: null, retries: [{ organizationId: studio, runsLeft: 2 }] };
    const find = vi.fn(() =>
      Promise.resolve<BillingEntitlementAnswer>({ snapshot: null, failure: 'outage' }),
    );
    const { reconcile } = reconciliation([atelier, lumen, studio], find, unchanged, cursor);

    await expect(reconcile.execute(input())).resolves.toMatchObject({
      visited: 0,
      failedOrganizationIds: [],
      outage: true,
    });
    expect(find).toHaveBeenCalledTimes(1);
    expect(cursor.state).toEqual({
      after: null,
      retries: [{ organizationId: studio, runsLeft: 2 }],
    });

    // Mid-page: the cursor keeps the last organization it finished with.
    cursor.state = { after: null, retries: [] };
    find.mockImplementationOnce(() => Promise.resolve(team(1)));
    await expect(reconcile.execute(input())).resolves.toMatchObject({ visited: 1, outage: true });
    expect(cursor.state).toEqual({ after: atelier, retries: [] });
  });

  it('stops at once when Billing does not allow the issuer or the actor of Storage', async () => {
    const [atelier = ''] = ids(1);
    const { reconcile, cursor } = reconciliation([atelier], () =>
      Promise.resolve<BillingEntitlementAnswer>({ snapshot: null, failure: 'unauthorized' }),
    );

    await expect(reconcile.execute(input())).resolves.toMatchObject({
      visited: 0,
      unauthorized: true,
    });
    expect(cursor.state).toEqual({ after: null, retries: [] });
  });

  it('charges a request that opened the breaker to its organization and stops before the next one', async () => {
    const [atelier = '', lumen = ''] = ids(2);
    const find = vi.fn(() =>
      Promise.resolve<BillingEntitlementAnswer>({ snapshot: null, failure: 'tripped' }),
    );
    const { reconcile, cursor } = reconciliation([atelier, lumen], find);

    await expect(reconcile.execute(input())).resolves.toMatchObject({
      visited: 1,
      failedOrganizationIds: [atelier],
      outage: true,
    });
    expect(find).toHaveBeenCalledTimes(1);
    expect(cursor.state).toEqual({
      after: atelier,
      retries: [{ organizationId: atelier, runsLeft: 3 }],
    });

    // Retried first, it is charged again and moves on towards the end of its retries.
    await reconcile.execute(input());
    expect(cursor.state.retries).toEqual([{ organizationId: atelier, runsLeft: 2 }]);
  });
});
