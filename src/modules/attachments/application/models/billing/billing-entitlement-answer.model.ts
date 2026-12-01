import type { StorageEntitlementSnapshot } from '../../../domain/value-objects/attachment/storage-entitlement-snapshot.value-object.js';

/**
 * What Billing's signed `getBillingEntitlementInternal` answered for an organization: its complete
 * committed snapshot, or why it confirmed none. `refused`: a client error of that organization;
 * `unavailable`: Billing could not answer for it (its `503 billing.unavailable`, a server error, a
 * timeout, `429`); `invalid`: an answer outside the contract. Two hold for every organization:
 * `unauthorized`, Billing refused Storage itself (its token, issuer or actor), a configuration
 * defect; `outage`, the circuit breaker is open and Billing was not asked.
 */
export type BillingEntitlementAnswer =
  | { readonly snapshot: StorageEntitlementSnapshot; readonly failure: null }
  | {
      readonly snapshot: null;
      readonly failure: 'refused' | 'unavailable' | 'invalid' | 'unauthorized' | 'outage';
    };
