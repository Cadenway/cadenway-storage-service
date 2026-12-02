import { GetBillingEntitlementInternalResponse } from '@cadenway/contracts/validators/internal/billing-service';
import { ProblemException } from '@cadenway/nest-common';
import type { InternalHttpClient } from '@cadenway/nest-common';
import { assertNoActiveTransaction } from '@cadenway/nest-common/database';

import type { BillingEntitlementAnswer } from '../../../application/models/billing/billing-entitlement-answer.model.js';
import type { BillingEntitlements } from '../../../application/ports/outbound/billing/attachment/billing-entitlements.port.js';

/** Status a tenant answer of Billing is relayed with, outside the circuit breaker of the client. */
const TENANT_ANSWER_STATUS = 409;

/** Most bytes of a `503` problem read to classify it; a larger one stays a plain `503`. */
const PROBLEM_BYTES_LIMIT = 8 * 1024;

/** Most bytes of any other answer; a larger one is a defect of Billing, a server error. */
const ANSWER_BYTES_LIMIT = 64 * 1024;

/** Statuses whose answer has no body. */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 204, 205, 304]);

/**
 * Reads a body, `limit` bytes at most, and cancels it beyond.
 *
 * @param response - The answer.
 * @param limit - The most bytes to keep.
 * @returns The bytes, or `null` when the body is larger.
 */
async function readCapped(
  response: Response,
  limit: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** The requests the reconciliation's client sent through its wrapped `fetch`. */
export class BillingCalls {
  // #region Properties
  /** Requests sent so far, retries included. */
  public sent = 0;
  // #endregion
}
/**
 * Wraps the `fetch` of the reconciliation's own `InternalHttpClient`:
 *
 * - **Within the call.** The body of a `2xx` answer is read here, inside the client's attempt, so
 *   its per-call timeout covers a body that stalls and its breaker counts it, then handed to the
 *   client whole. An answer over 64 KiB, which the contract never gives, becomes a `502`. Any other
 *   answer but the `503` below (a `401` or a `403` included) reaches the client untouched.
 * - **Counted.** Each request sent increments `calls.sent`, so a caller can tell an open circuit
 *   met before any request from one its own request tripped.
 * - **Tenant answers outside the breaker.** A `503` whose problem has a `billing.*` code
 *   (`billing.unavailable`: Billing could not establish that organization's state) reaches the
 *   client as a `409` with the same body, a client error the breaker does not count and the client
 *   does not retry, so Billing's answer about one organization never opens the breaker for the
 *   others. Only its first 8 KiB are read to classify it; a larger one, any other `503`, another
 *   server error, a stall or a lost connection still counts, as the client counts them.
 *
 * @param fetchImplementation - The `fetch` to wrap; the native one by default.
 * @param calls - Counts the requests sent.
 * @returns The wrapped `fetch`.
 */
export function billingAnswersReadWithinTheCall(
  fetchImplementation: typeof fetch = fetch,
  calls: BillingCalls = new BillingCalls(),
): typeof fetch {
  return async (input, init) => {
    calls.sent += 1;
    const response = await fetchImplementation(input, init);
    const { status, statusText, headers } = response;
    const mediaType = headers.get('content-type')?.split(';', 1)[0]?.trim();
    if (status === 503 && mediaType === 'application/problem+json') {
      const bytes = await readCapped(response, PROBLEM_BYTES_LIMIT);
      if (bytes === null) return new Response(null, { status, statusText });
      let code: unknown;
      try {
        code = (JSON.parse(new TextDecoder().decode(bytes)) as { readonly code?: unknown }).code;
      } catch {
        code = undefined;
      }
      const tenant = typeof code === 'string' && code.startsWith('billing.');
      return new Response(bytes, { status: tenant ? TENANT_ANSWER_STATUS : status, headers });
    }
    // Any other refusal or failure, a 401 or a 403 included, reaches the client untouched.
    if (status < 200 || status > 299 || NULL_BODY_STATUSES.has(status)) return response;
    const bytes = await readCapped(response, ANSWER_BYTES_LIMIT);
    if (bytes === null) return new Response(null, { status: 502 });
    return new Response(bytes, { status, statusText, headers });
  };
}
/**
 * `BillingEntitlements` on `GET /internal/v1/billing/entitlement` of billing-service
 * (`getBillingEntitlementInternal`), signed for the organization with the `system` actor
 * `storage-service`, the issuer the contract allows besides `organization-service`. The client
 * enforces the per-call timeout and counts stalls in its breaker; the caller's signal is passed as
 * is. Only a `200` with a JSON body the generated validator accepts and `Cache-Control: private,
 * no-store` answers a snapshot; anything else answers why none. Never called inside a transaction.
 */
export class HttpBillingEntitlements implements BillingEntitlements {
  // #region Constructor
  /**
   * Takes the signed client of Billing, built with `billingAnswersReadWithinTheCall` and the same
   * `calls`, which tell an open circuit met before any request from one this call tripped.
   */
  public constructor(
    private readonly billing: InternalHttpClient,
    private readonly calls: BillingCalls = new BillingCalls(),
  ) {}
  // #endregion

  // #region Methods
  /** Reads the current entitlement of an organization, within the caller's signal. */
  public async find(
    organizationId: string,
    signal: AbortSignal,
  ): Promise<BillingEntitlementAnswer> {
    assertNoActiveTransaction();
    const sentBefore = this.calls.sent;
    let response: Response;
    try {
      response = await this.billing.fetch('/internal/v1/billing/entitlement', {
        claims: {
          organizationId,
          actor: { type: 'system', id: 'storage-service' },
          scopes: [],
        },
        headers: { accept: 'application/json, application/problem+json' },
        signal,
        cache: 'no-store',
      });
    } catch (error) {
      const failure = failureOf(error);
      // The breaker opened on this very call (its retry found it open): this organization's request
      // failed, and the run stops before the next one.
      const tripped = failure === 'outage' && this.calls.sent > sentBefore;
      return { snapshot: null, failure: tripped ? 'tripped' : failure };
    }
    const mediaType: string | undefined = response.headers
      .get('content-type')
      ?.split(';', 1)[0]
      ?.trim();
    if (
      response.status === 200 &&
      mediaType === 'application/json' &&
      response.headers.get('cache-control')?.trim().toLowerCase() === 'private, no-store'
    ) {
      try {
        const entitlement = GetBillingEntitlementInternalResponse.parse(await response.json());
        return {
          snapshot: {
            version: entitlement.version,
            plan: entitlement.plan,
            seatLimit: entitlement.seatLimit,
            limitBytes: BigInt(entitlement.storageByteLimit),
          },
          failure: null,
        };
      } catch {
        // A body cut short or outside the contract confirms nothing.
        return { snapshot: null, failure: 'invalid' };
      }
    }
    void response.body?.cancel().catch(() => undefined);
    return { snapshot: null, failure: 'invalid' };
  }
  // #endregion
}

/**
 * Refusals of Storage itself, the same for every organization: its token refused
 * (`upstream.unauthorized`, which the client makes of a `401`), or its issuer or actor not allowed
 * by the operation (`403 auth.issuer-not-allowed`, `auth.actor-not-allowed`).
 */
const RUN_WIDE_REFUSALS: ReadonlySet<string> = new Set([
  'upstream.unauthorized',
  'auth.issuer-not-allowed',
  'auth.actor-not-allowed',
]);

/**
 * Why a call confirmed nothing: the client throws a `ProblemException` for every answer of `400`
 * or more and every failure to answer. An open circuit is an `outage`: Billing was not asked.
 *
 * @param error - What the client threw.
 * @returns The failure of the answer.
 */
function failureOf(error: unknown): 'refused' | 'unavailable' | 'unauthorized' | 'outage' {
  if (!(error instanceof ProblemException)) return 'unavailable';
  const { code, status } = error.problem;
  if (RUN_WIDE_REFUSALS.has(code)) return 'unauthorized';
  if (code === 'upstream.circuit-open') return 'outage';
  if (code.startsWith('billing.') || status === 503 || status === 429) return 'unavailable';
  return 'refused';
}
