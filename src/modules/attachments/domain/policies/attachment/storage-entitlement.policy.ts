import type { StorageEntitlementSnapshot } from '../../value-objects/attachment/storage-entitlement-snapshot.value-object.js';
import type { StorageEntitlement } from '../../value-objects/attachment/storage-entitlement.value-object.js';

/**
 * The legacy Free baseline, Billing's version-zero snapshot of five seats and 2,000,000,000 bytes
 * (`openapi/internal/billing-service.yaml`, `getBillingEntitlementInternal`). It applies until
 * Storage accepts a committed entitlement, such as the current Free allowance Billing commits at
 * the next version when it migrates the organization.
 */
export const freeStorageEntitlement: StorageEntitlement = {
  version: 0,
  limitBytes: 2_000_000_000n,
};

/**
 * The current Free allowance of a committed Free snapshot: ten seats and 5,000,000,000 bytes
 * (`asyncapi/billing-service.yaml`, `subscription.changed.v1`: "Jusqu'à 10 membres", "5 Go de
 * stockage").
 */
export const currentFreeAllowance = { seatLimit: 10, limitBytes: 5_000_000_000n } as const;

/** The former Free allowance of the legacy baseline: five seats and 2,000,000,000 bytes. */
const legacyFreeAllowance = {
  seatLimit: 5,
  limitBytes: freeStorageEntitlement.limitBytes,
} as const;

/**
 * Whether a Free snapshot carries a Free allowance Billing commits at its version
 * (`asyncapi/billing-service.yaml`, `subscription.changed.v1`): version zero is only the legacy
 * baseline; a committed version carries the current allowance, or the former one Billing
 * committed before it migrated the organization.
 *
 * @param proposed - The verified Billing snapshot.
 * @returns `true` for a canonical Free snapshot.
 */
function isCanonicalFree(proposed: StorageEntitlementSnapshot): boolean {
  const matches = (allowance: { readonly seatLimit: number; readonly limitBytes: bigint }) =>
    proposed.seatLimit === allowance.seatLimit && proposed.limitBytes === allowance.limitBytes;
  if (proposed.plan !== 'free') return false;
  if (proposed.version === freeStorageEntitlement.version) return matches(legacyFreeAllowance);
  return matches(currentFreeAllowance) || matches(legacyFreeAllowance);
}

/**
 * Classifies a Billing snapshot against the locked Storage projection.
 * A canonical Free snapshot may lower the ceiling (a return to Free); the legacy baseline stays a
 * valid version zero. An entitlement's version may advance even when Storage missed an earlier
 * snapshot.
 */
export function classifyStorageEntitlement(
  current: StorageEntitlement,
  proposed: StorageEntitlementSnapshot,
): 'newer' | 'unchanged' | 'stale' | 'conflict' | 'decrease' | 'invalid' {
  const canonicalFree = isCanonicalFree(proposed);
  if (
    !Number.isSafeInteger(proposed.version) ||
    proposed.version < 0 ||
    !Number.isSafeInteger(proposed.seatLimit) ||
    proposed.seatLimit < 1 ||
    proposed.limitBytes < freeStorageEntitlement.limitBytes ||
    proposed.limitBytes > BigInt(Number.MAX_SAFE_INTEGER) ||
    ((proposed.version === 0 || proposed.plan === 'free') && !canonicalFree)
  ) {
    return 'invalid';
  }

  if (proposed.version < current.version) return 'stale';
  if (proposed.version === current.version) {
    return proposed.limitBytes === current.limitBytes ? 'unchanged' : 'conflict';
  }
  return proposed.limitBytes < current.limitBytes && !canonicalFree ? 'decrease' : 'newer';
}
