import type { StorageEntitlementSnapshot } from '../../../domain/value-objects/attachment/storage-entitlement-snapshot.value-object.js';

/**
 * What Billing's signed `getBillingEntitlementInternal` answered for an organization: its complete
 * committed snapshot, or why it confirmed none (`refused`: a client error but `429`, a token Billing
 * does not trust included; `unavailable`: a server error, `429`, a timeout or a transport failure;
 * `invalid`: any answer outside the contract).
 */
export type BillingEntitlementAnswer =
  | { readonly snapshot: StorageEntitlementSnapshot; readonly failure: null }
  | { readonly snapshot: null; readonly failure: 'refused' | 'unavailable' | 'invalid' };
