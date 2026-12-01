import type { InternalHttpClient } from '@cadenway/nest-common';
import { describe, expect, it } from 'vitest';

import { HttpBillingEntitlements } from './http-billing-entitlements.adapter.js';

const ATELIER_NORD: string = '0190f1c0-a3c2-7000-8000-000000000001';

const FREE = { plan: 'free', seatLimit: 10, storageByteLimit: 5_000_000_000, version: 1 };

/** A Billing client that answers `respond`, recording the claims it was asked to sign. */
function billing(respond: () => Response | Promise<Response>): {
  readonly adapter: HttpBillingEntitlements;
  readonly claims: unknown[];
} {
  const claims: unknown[] = [];
  const client: Pick<InternalHttpClient, 'fetch'> = {
    fetch: (_path, init) => {
      claims.push(init?.claims);
      if (init?.signal?.aborted === true)
        return Promise.reject(new Error('The deadline aborted the call.'));
      return Promise.resolve(respond());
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

describe('HttpBillingEntitlements', () => {
  it('answers the snapshot of a conforming answer, signed as the storage-service system actor', async () => {
    const { adapter, claims } = billing(() => json(200, FREE));

    await expect(adapter.find(ATELIER_NORD, new AbortController().signal)).resolves.toEqual({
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
    ['refused', () => json(401, { code: 'auth.invalid-token' })],
    ['refused', () => json(403, { code: 'auth.forbidden' })],
    ['unavailable', () => json(503, { code: 'billing.unavailable' })],
    ['unavailable', () => json(429, { code: 'rate-limited' })],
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
      await expect(
        billing(respond).adapter.find(ATELIER_NORD, new AbortController().signal),
      ).resolves.toEqual({
        snapshot: null,
        failure,
      });
    },
  );

  it('answers unavailable, without calling Billing to the end, once the deadline of the caller passed', async () => {
    const deadline = new AbortController();
    deadline.abort();
    await expect(
      billing(() => json(200, FREE)).adapter.find(ATELIER_NORD, deadline.signal),
    ).resolves.toEqual({ snapshot: null, failure: 'unavailable' });
  });
});
