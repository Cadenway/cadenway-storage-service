import { generateKeyPairSync } from 'node:crypto';

import { InternalHttpClient, InternalTokenSigner, ProblemException } from '@cadenway/nest-common';
import { describe, expect, it, vi } from 'vitest';

import type { EntitlementReconciliationState } from '../../../application/models/billing/entitlement-reconciliation-state.model.js';
import { ReconcileStorageEntitlements } from '../../../application/use-cases/commands/attachment/reconcile-storage-entitlements/reconcile-storage-entitlements.use-case.js';
import {
  BillingCalls,
  billingAnswersReadWithinTheCall,
  HttpBillingEntitlements,
} from './http-billing-entitlements.adapter.js';

const ATELIER_NORD: string = '0190f1c0-a3c2-7000-8000-000000000001';

const FREE = { plan: 'free', seatLimit: 10, storageByteLimit: 5_000_000_000, version: 1 };

/** A Billing client that answers `respond`, recording the claims it was asked to sign. */
function billing(respond: () => Response | Promise<Response>): {
  readonly adapter: HttpBillingEntitlements;
  readonly claims: unknown[];
} {
  const claims: unknown[] = [];
  const client: Pick<InternalHttpClient, 'fetch'> = {
    fetch: async (_path, init) => {
      claims.push(init?.claims);
      if (init?.signal?.aborted === true) throw new Error('The deadline aborted the call.');
      return respond();
    },
  };
  return { adapter: new HttpBillingEntitlements(client as InternalHttpClient), claims };
}

/** A JSON answer of Billing. */
function json(status: number, body: unknown, cacheControl = 'private, no-store'): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': cacheControl },
  });
}

/** A problem answer of Billing. */
function problem(status: number, code: string): Response {
  return new Response(JSON.stringify({ type: 'about:blank', title: 'Problem', status, code }), {
    status,
    headers: { 'content-type': 'application/problem+json', 'cache-control': 'private, no-store' },
  });
}

/** What the client throws for an answer, as `InternalHttpClient` relays it. */
function thrown(status: 403 | 409 | 503, code: string): () => never {
  return () => {
    throw new ProblemException({ status, code });
  };
}

const signal = (): AbortSignal => new AbortController().signal;

describe('HttpBillingEntitlements', () => {
  it('answers the snapshot of a conforming answer, signed as the storage-service system actor', async () => {
    const { adapter, claims } = billing(() => json(200, FREE));

    await expect(adapter.find(ATELIER_NORD, signal())).resolves.toEqual({
      snapshot: { plan: 'free', seatLimit: 10, limitBytes: 5_000_000_000n, version: 1 },
      failure: null,
    });
    expect(claims).toEqual([
      {
        organizationId: ATELIER_NORD,
        actor: { type: 'system', id: 'storage-service' },
        scopes: [],
      },
    ]);
  });

  it.each([
    ['refused', thrown(409, 'request.conflict')],
    ['unavailable', thrown(409, 'billing.unavailable')],
    ['unavailable', thrown(503, 'upstream.unavailable')],
    ['outage', thrown(503, 'upstream.circuit-open')],
    ['unauthorized', thrown(503, 'upstream.unauthorized')],
    ['unauthorized', thrown(403, 'auth.issuer-not-allowed')],
    ['unauthorized', thrown(403, 'auth.actor-not-allowed')],
    ['refused', thrown(403, 'auth.forbidden')],
    ['invalid', () => json(200, { plan: 'team' })],
    ['invalid', () => json(200, FREE, 'max-age=60')],
    [
      'unavailable',
      () => {
        throw new TypeError('fetch failed');
      },
    ],
  ] as const)(
    'answers %s for a failed confirmation, never a snapshot',
    async (failure, respond) => {
      await expect(billing(respond).adapter.find(ATELIER_NORD, signal())).resolves.toEqual({
        snapshot: null,
        failure,
      });
    },
  );

  it('answers unavailable once the deadline of the caller passed', async () => {
    const deadline = new AbortController();
    deadline.abort();
    await expect(
      billing(() => json(200, FREE)).adapter.find(ATELIER_NORD, deadline.signal),
    ).resolves.toEqual({ snapshot: null, failure: 'unavailable' });
  });
});

describe('billingAnswersReadWithinTheCall', () => {
  it('relays a billing problem of one organization as a 409 and leaves other answers as they are', async () => {
    const answers = [
      problem(503, 'billing.unavailable'),
      problem(503, 'proxy.down'),
      json(200, FREE),
    ];
    const wrapped = billingAnswersReadWithinTheCall(() =>
      Promise.resolve(answers.shift() ?? json(200, FREE)),
    );

    const tenant = await wrapped('http://billing.test/');
    expect(tenant.status).toBe(409);
    await expect(tenant.json()).resolves.toMatchObject({ code: 'billing.unavailable' });
    expect((await wrapped('http://billing.test/')).status).toBe(503);
    expect((await wrapped('http://billing.test/')).status).toBe(200);
  });

  it('classifies a problem from its first 8 KiB only: a larger one stays a plain 503', async () => {
    const large = new Response(
      JSON.stringify({ status: 503, code: 'billing.unavailable', detail: 'x'.repeat(9_000) }),
      { status: 503, headers: { 'content-type': 'application/problem+json' } },
    );
    const answer = await billingAnswersReadWithinTheCall(() => Promise.resolve(large))(
      'http://billing.test/',
    );

    expect(answer.status).toBe(503);
    await expect(answer.text()).resolves.toBe('');
  });

  it('reads the whole answer before the client gets it, and makes an oversized one a 502', async () => {
    let pulled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled = true;
        controller.enqueue(new TextEncoder().encode(JSON.stringify(FREE)));
        controller.close();
      },
    });
    const read = await billingAnswersReadWithinTheCall(() =>
      Promise.resolve(new Response(body, { status: 200 })),
    )('http://billing.test/');
    expect(pulled).toBe(true);
    await expect(read.json()).resolves.toEqual(FREE);

    const oversized = await billingAnswersReadWithinTheCall(() =>
      Promise.resolve(new Response('x'.repeat(70_000), { status: 200 })),
    )('http://billing.test/');
    expect(oversized.status).toBe(502);
  });
});

/** A real internal client of Billing on `fetchImplementation`, signed as `storage-service`. */
async function realClient(
  fetchImplementation: typeof fetch,
  limits: {
    readonly callTimeoutMs?: number;
    readonly breakerThreshold?: number;
    readonly breakerHalfOpenAfterMs?: number;
  } = {},
): Promise<InternalHttpClient> {
  const { privateKey } = generateKeyPairSync('ed25519');
  const { x, d } = privateKey.export({ format: 'jwk' });
  return new InternalHttpClient({
    service: 'billing-service',
    baseUrl: 'http://billing.test',
    signer: await InternalTokenSigner.create({
      issuer: 'storage-service',
      privateJwk: { kty: 'OKP', crv: 'Ed25519', x: x ?? '', d: d ?? '', kid: 'storage-test' },
    }),
    fetch: fetchImplementation,
    ...limits,
  });
}

/** The organization a call of the real client is signed for. */
function organizationOf(init: RequestInit | undefined, organizations: readonly string[]): string {
  const token = new Headers(init?.headers).get('authorization')?.replace('Bearer ', '') ?? '';
  const claims = Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8');
  return organizations.find((id) => claims.includes(id)) ?? 'unknown';
}

/** The reconciliation over organizations through client, with its state in memory. */
function reconciliationThrough(
  client: InternalHttpClient,
  organizations: readonly string[],
  calls: BillingCalls = new BillingCalls(),
) {
  const holder: { state: EntitlementReconciliationState; applied: string[] } = {
    state: { after: null, retries: [] },
    applied: [],
  };
  const reconcile = new ReconcileStorageEntitlements(
    {
      acquire: () => Promise.resolve({ id: 'lease', state: holder.state }),
      advance: (_lease, next) => {
        holder.state = next;
        return Promise.resolve(true);
      },
      release: (_lease, next) => {
        holder.state = next;
        return Promise.resolve();
      },
    },
    {
      listOrganizations: (after, limit) =>
        Promise.resolve(organizations.filter((id) => after === null || id > after).slice(0, limit)),
    },
    new HttpBillingEntitlements(client, calls),
    {
      execute: vi.fn(({ organizationId }: { readonly organizationId: string }) => {
        holder.applied.push(organizationId);
        return Promise.resolve('applied' as const);
      }),
    },
  );
  const run = () =>
    reconcile.execute({
      signal: new AbortController().signal,
      inOrganization: (_organizationId, work) => work(),
    });
  return { holder, run };
}

describe('reconciliation through the real internal client', () => {
  const [failingA, failingB, failingC, healthy] = [1, 2, 3, 4].map(
    (index) => `0190f1c0-a3c2-7000-8000-00000000000${String(index)}`,
  ) as [string, string, string, string];
  const organizations = [failingA, failingB, failingC, healthy];

  /** Billing answering `503 billing.unavailable` for three organizations and the fourth's snapshot. */
  const billingService: typeof fetch = (_input, init) =>
    Promise.resolve(
      organizationOf(init, organizations) === healthy
        ? json(200, FREE)
        : problem(503, 'billing.unavailable'),
    );

  /** The organizations applied within two runs, with the given `fetch`. */
  async function reach(fetchImplementation: typeof fetch): Promise<readonly string[]> {
    const { holder, run } = reconciliationThrough(
      await realClient(fetchImplementation),
      organizations,
    );
    for (let round = 0; round < 2 && holder.applied.length === 0; round += 1) await run();
    return holder.applied;
  }

  it('reaches a healthy organization within two runs while Billing fails three others', async () => {
    await expect(reach(billingAnswersReadWithinTheCall(billingService))).resolves.toEqual([
      healthy,
    ]);
  });

  it('would starve it with the plain fetch, whose tenant answers open the shared breaker', async () => {
    await expect(reach(billingService)).resolves.toEqual([]);
  });

  it('charges a call that reopens the half-open breaker to its organization, which never pins the run', async () => {
    const [failing, next] = ids5() as [string, string];
    const pages = [failing, next];
    let mode: 'down' | 'failing-only' | 'up' = 'down';
    const calls: string[] = [];
    const billingAnswers: typeof fetch = (_input, init) => {
      const organizationId = organizationOf(init, pages);
      calls.push(organizationId);
      const down = mode === 'down' || (mode === 'failing-only' && organizationId === failing);
      return Promise.resolve(down ? new Response('Bad gateway', { status: 503 }) : json(200, FREE));
    };
    const sent = new BillingCalls();
    const { holder, run } = reconciliationThrough(
      await realClient(billingAnswersReadWithinTheCall(billingAnswers, sent), {
        breakerThreshold: 2,
        breakerHalfOpenAfterMs: 50,
      }),
      pages,
      sent,
    );

    // Billing is down: the first organization fails twice, which opens the breaker; the second is
    // not asked, nor charged.
    await expect(run()).resolves.toMatchObject({ failedOrganizationIds: [failing], outage: true });
    expect(holder.state.retries).toEqual([{ organizationId: failing, runsLeft: 3 }]);

    // Half-open, its trial request fails and the retry meets the reopened breaker: the call is
    // charged to that organization, and the run stops before the next one.
    mode = 'failing-only';
    calls.length = 0;
    await new Promise((resolve) => setTimeout(resolve, 60));
    await expect(run()).resolves.toMatchObject({ failedOrganizationIds: [failing], outage: true });
    expect(calls).toEqual([failing]);
    expect(holder.state.retries).toEqual([{ organizationId: failing, runsLeft: 2 }]);

    // Billing recovers: the next run reaches both.
    mode = 'up';
    calls.length = 0;
    await new Promise((resolve) => setTimeout(resolve, 60));
    await expect(run()).resolves.toMatchObject({ applied: 2, outage: false });
    expect(calls).toEqual([failing, next]);
  });

  it('passes a 401 and a 403 of Billing through untouched, which stop the run as a refusal of Storage', async () => {
    const answers = [
      () => new Response('', { status: 401 }),
      () => problem(403, 'auth.issuer-not-allowed'),
    ];
    for (const answer of answers) {
      const adapter = new HttpBillingEntitlements(
        await realClient(billingAnswersReadWithinTheCall(() => Promise.resolve(answer()))),
      );
      await expect(adapter.find(ATELIER_NORD, signal())).resolves.toEqual({
        snapshot: null,
        failure: 'unauthorized',
      });
    }
  });
  it('stops at an open breaker mid-page and resumes at the first unchecked organization', async () => {
    const pages = ids5();
    const [first, second] = pages as [string, string];
    // Billing answers the first call, then is down (a 503 without a problem) until it is back.
    let back = false;
    const calls: string[] = [];
    const billingAnswers: typeof fetch = (_input, init) => {
      calls.push(organizationOf(init, pages));
      const down = !back && calls.length > 1;
      return Promise.resolve(down ? new Response('Bad gateway', { status: 503 }) : json(200, FREE));
    };
    const { holder, run } = reconciliationThrough(
      await realClient(billingAnswersReadWithinTheCall(billingAnswers), {
        breakerThreshold: 2,
        breakerHalfOpenAfterMs: 50,
      }),
      pages,
    );

    // The second organization fails twice (its attempt and the retry), which opens the breaker:
    // the third is never asked, and the run stops before it.
    await expect(run()).resolves.toMatchObject({
      visited: 2,
      applied: 1,
      failedOrganizationIds: [second],
      outage: true,
    });
    expect(holder.state).toEqual({
      after: second,
      retries: [{ organizationId: second, runsLeft: 3 }],
    });
    expect(calls).toEqual([first, second, second]);

    // Billing is back once the breaker lets a trial through: the retry, then the cursor from the
    // third organization, the first unchecked one.
    back = true;
    calls.length = 0;
    await new Promise((resolve) => setTimeout(resolve, 60));
    await expect(run()).resolves.toMatchObject({ applied: 4, outage: false });
    expect(calls).toEqual([second, ...pages.slice(2)]);
    expect(holder.state.retries).toEqual([]);
  });
  it('counts a body that stalls past the call timeout toward the breaker', async () => {
    let calls = 0;
    const stalling: typeof fetch = (_input, init) => {
      calls += 1;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener('abort', () => {
            controller.error(new Error('aborted'));
          });
        },
      });
      return Promise.resolve(
        new Response(body, {
          status: 200,
          headers: { 'content-type': 'application/json', 'cache-control': 'private, no-store' },
        }),
      );
    };
    const adapter = new HttpBillingEntitlements(
      await realClient(billingAnswersReadWithinTheCall(stalling), {
        callTimeoutMs: 50,
        breakerThreshold: 2,
      }),
    );

    await expect(adapter.find(ATELIER_NORD, signal())).resolves.toEqual({
      snapshot: null,
      failure: 'unavailable',
    });
    await expect(adapter.find(ATELIER_NORD, signal())).resolves.toEqual({
      snapshot: null,
      failure: 'unavailable',
    });
    await expect(adapter.find(ATELIER_NORD, signal())).resolves.toEqual({
      snapshot: null,
      failure: 'outage',
    });
    expect(calls).toBe(2);
  });
});

/** Five organization ids in ascending order. */
function ids5(): readonly string[] {
  return [1, 2, 3, 4, 5].map((index) => `0190f1c0-a3c2-7000-8000-00000000001${String(index)}`);
}
