import { GetBillingEntitlementInternalResponse } from '@cadenway/contracts/validators/internal/billing-service';
import type { InternalHttpClient } from '@cadenway/nest-common';
import { assertNoActiveTransaction } from '@cadenway/nest-common/database';

import type { BillingEntitlementAnswer } from '../../../application/models/billing/billing-entitlement-answer.model.js';
import type { BillingEntitlements } from '../../../application/ports/outbound/billing/attachment/billing-entitlements.port.js';

/**
 * `BillingEntitlements` on `GET /internal/v1/billing/entitlement` of billing-service
 * (`getBillingEntitlementInternal`), signed for the organization with the `system` actor
 * `storage-service`, the issuer the contract allows besides `organization-service`. Only a `200`
 * with a JSON body the generated validator accepts and `Cache-Control: private, no-store` answers a
 * snapshot; anything else answers why none (`refused`, `unavailable` or `invalid`). Never called
 * inside a transaction.
 */
export class HttpBillingEntitlements implements BillingEntitlements {
  // #region Constructor
  /** Takes the signed client of Billing. */
  public constructor(private readonly billing: InternalHttpClient) {}
  // #endregion

  // #region Methods
  /** Reads the current entitlement of an organization, within 2 s and the caller's signal. */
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
        signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)]),
        cache: 'no-store',
      });
    } catch {
      return { snapshot: null, failure: 'unavailable' };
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
    if (response.status >= 500 || response.status === 429) {
      return { snapshot: null, failure: 'unavailable' };
    }
    return { snapshot: null, failure: response.status >= 400 ? 'refused' : 'invalid' };
  }
  // #endregion
}
