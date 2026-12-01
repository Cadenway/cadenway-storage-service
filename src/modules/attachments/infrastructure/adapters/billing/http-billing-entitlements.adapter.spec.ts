import { generateKeyPairSync } from 'node:crypto';

import { InternalHttpClient, InternalTokenSigner, ProblemException } from '@cadenway/nest-common';
import { describe, expect, it, vi } from 'vitest';

import type { EntitlementReconciliationState } from '../../../application/models/billing/entitlement-reconciliation-state.model.js';
import { ReconcileStorageEntitlements } from '../../../application/use-cases/commands/attachment/reconcile-storage-entitlements/reconcile-storage-entitlements.use-case.js';
import {
  HttpBillingEntitlements,
  tenantAnswersOutsideTheBreaker,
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
function thrown(status: 409 | 503, code: string): () => never {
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
    ['unavailable', thrown(503, 'upstream.circuit-open')],
    ['unauthorized', thrown(503, 'upstream.unauthorized')],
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

describe('tenantAnswersOutsideTheBreaker', () => {
  it('relays a billing problem of one organization as a 409 and leaves other answers as they are', async () => {
    const answers = [
      problem(503, 'billing.unavailable'),
      problem(503, 'proxy.down'),
      json(200, FREE),
    ];
    const wrapped = tenantAnswersOutsideTheBreaker(() =>
      Promise.resolve(answers.shift() ?? json(200, FREE)),
    );

    const tenant = await wrapped('http://billing.test/');
    expect(tenant.status).toBe(409);
    await expect(tenant.json()).resolves.toMatchObject({ code: 'billing.unavailable' });
    expect((await wrapped('http://billing.test/')).status).toBe(503);
    expect((await wrapped('http://billing.test/')).status).toBe(200);
  });
});

describe('reconciliation through the real internal client', () => {
  const [failingA, failingB, failingC, healthy] = [1, 2, 3, 4].map(
    (index) => `0190f1c0-a3c2-7000-8000-00000000000${String(index)}`,
  ) as [string, string, string, string];

  /** Billing answering `503 billing.unavailable` for three organizations and the fourth's snapshot. */
  const billingService: typeof fetch = (_input, init) => {
    const token = new Headers(init?.headers).get('authorization')?.replace('Bearer ', '') ?? '';
    const claims = Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8');
    return Promise.resolve(
      claims.includes(healthy) ? json(200, FREE) : problem(503, 'billing.unavailable'),
    );
  };

  /** A run of the reconciliation over the four organizations, with the given `fetch`. */
  async function reach(fetchImplementation: typeof fetch): Promise<readonly string[]> {
    const { privateKey } = generateKeyPairSync('ed25519');
    const { x, d } = privateKey.export({ format: 'jwk' });
    const client = new InternalHttpClient({
      service: 'billing-service',
      baseUrl: 'http://billing.test',
      signer: await InternalTokenSigner.create({
        issuer: 'storage-service',
        privateJwk: { kty: 'OKP', crv: 'Ed25519', x: x ?? '', d: d ?? '', kid: 'storage-test' },
      }),
      fetch: fetchImplementation,
    });
    let state: EntitlementReconciliationState = { after: null, retries: [] };
    const applied: string[] = [];
    const reconcile = new ReconcileStorageEntitlements(
      {
        acquire: () => Promise.resolve({ id: 'lease', state }),
        advance: (_lease, next) => {
          state = next;
          return Promise.resolve(true);
        },
        release: (_lease, next) => {
          state = next;
          return Promise.resolve();
        },
      },
      {
        listOrganizations: (after, limit) =>
          Promise.resolve(
            [failingA, failingB, failingC, healthy]
              .filter((id) => after === null || id > after)
              .slice(0, limit),
          ),
      },
      new HttpBillingEntitlements(client),
      {
        execute: vi.fn(({ organizationId }: { readonly organizationId: string }) => {
          applied.push(organizationId);
          return Promise.resolve('applied' as const);
        }),
      },
    );
    for (let run = 0; run < 2 && applied.length === 0; run += 1) {
      await reconcile.execute({
        signal: new AbortController().signal,
        inOrganization: (_organizationId, work) => work(),
      });
    }
    return applied;
  }

  it('reaches a healthy organization within two runs while Billing fails three others', async () => {
    await expect(reach(tenantAnswersOutsideTheBreaker(billingService))).resolves.toEqual([healthy]);
  });

  it('would starve it with the plain fetch, whose tenant answers open the shared breaker', async () => {
    await expect(reach(billingService)).resolves.toEqual([]);
  });
});
