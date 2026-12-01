import type { StorageEntitlementSnapshot } from '../../../domain/value-objects/attachment/storage-entitlement-snapshot.value-object.js';

/**
 * What Billing's signed `getBillingEntitlementInternal` answered for an organization: its complete
 * committed snapshot, or why it confirmed none. `refused`: a client error of that organization;
 * `unavailable`: Billing could not answer for it (its `503 billing.unavailable`, a server error, a
 * timeout, an open circuit, `429`); `invalid`: an answer outside the contract; `unauthorized`:
 * Billing refused Storage's own token (`upstream.unauthorized`), a configuration defect that holds
 * for every organization.
 */
export type BillingEntitlementAnswer =
  | { readonly snapshot: StorageEntitlementSnapshot; readonly failure: null }
  | {
      readonly snapshot: null;
      readonly failure: 'refused' | 'unavailable' | 'invalid' | 'unauthorized';
    };
