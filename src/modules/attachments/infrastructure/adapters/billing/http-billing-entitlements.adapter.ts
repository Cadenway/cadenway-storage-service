import { GetBillingEntitlementInternalResponse } from '@cadenway/contracts/validators/internal/billing-service';
import { ProblemException } from '@cadenway/nest-common';
import type { InternalHttpClient } from '@cadenway/nest-common';
import { assertNoActiveTransaction } from '@cadenway/nest-common/database';

import type { BillingEntitlementAnswer } from '../../../application/models/billing/billing-entitlement-answer.model.js';
import type { BillingEntitlements } from '../../../application/ports/outbound/billing/attachment/billing-entitlements.port.js';

/** Status a tenant answer of Billing is relayed with, outside the circuit breaker of the client. */
const TENANT_ANSWER_STATUS = 409;

/**
 * Wraps the `fetch` of the reconciliation's own `InternalHttpClient` so that Billing's answer about
 * one organization never opens the circuit breaker for the others: a `503` whose body is a problem
 * with a `billing.*` code (`billing.unavailable`: Billing could not establish that organization's
 * state) reaches the client as a `409` with the same body, a client error the breaker does not
 * count and the client does not retry. Any other `503`, a server error without such a body, a
 * stalled call or a lost connection still counts, as the client counts them.
 *
 * @param fetchImplementation - The `fetch` to wrap; the native one by default.
 * @returns The wrapped `fetch`.
 */
export function tenantAnswersOutsideTheBreaker(
  fetchImplementation: typeof fetch = fetch,
): typeof fetch {
  return async (input, init) => {
    const response = await fetchImplementation(input, init);
    const mediaType = response.headers.get('content-type')?.split(';', 1)[0]?.trim();
    if (response.status !== 503 || mediaType !== 'application/problem+json') return response;
    const body = await response.text();
    let code: unknown;
    try {
      code = (JSON.parse(body) as { readonly code?: unknown }).code;
    } catch {
      code = undefined;
    }
    if (typeof code !== 'string' || !code.startsWith('billing.')) {
      return new Response(body, { status: response.status, headers: response.headers });
    }
    return new Response(body, { status: TENANT_ANSWER_STATUS, headers: response.headers });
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
  /** Takes the signed client of Billing, built with `tenantAnswersOutsideTheBreaker`. */
  public constructor(private readonly billing: InternalHttpClient) {}
  // #endregion

  // #region Methods
  /** Reads the current entitlement of an organization, within the caller's signal. */
  public async find(
    organizationId: string,
    signal: AbortSignal,
  ): Promise<BillingEntitlementAnswer> {
    assertNoActiveTransaction();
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
      return { snapshot: null, failure: failureOf(error) };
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
 * Why a call confirmed nothing: the client throws a `ProblemException` for every answer of `400`
 * or more and every failure to answer.
 *
 * @param error - What the client threw.
 * @returns The failure of the answer.
 */
function failureOf(error: unknown): 'refused' | 'unavailable' | 'unauthorized' {
  if (!(error instanceof ProblemException)) return 'unavailable';
  const { code, status } = error.problem;
  if (code === 'upstream.unauthorized') return 'unauthorized';
  if (code.startsWith('billing.') || status === 503 || status === 429) return 'unavailable';
  return 'refused';
}
