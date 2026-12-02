import type { TransactionScope } from '@cadenway/nest-common/database';
import { eq, sql } from 'drizzle-orm';
import type { AnyColumn, SQL } from 'drizzle-orm';

import { AttachmentOrganizationDeleted } from '../../../../../application/ports/outbound/transactions/attachment/attachment-unit-of-work.port.js';
import { attachmentOrganizationTombstones } from '../../schemas/attachment/attachment-organization-tombstones.schema.js';

/** Requires the tenant scope of the organization the statement names. */
function requireTenant(scope: TransactionScope, organizationId: string): string {
  const id = organizationId.toLowerCase();
  if (scope.kind !== 'tenant' || scope.organizationId?.toLowerCase() !== id) {
    throw new Error('The organization fence requires its tenant scope.');
  }
  return id;
}

/**
 * Refuses a tenant transaction of an organization deleted for good, before it reads or writes any
 * attachment row. A key share lock on the tombstone is not needed: the erasure starts only after a
 * delay that outlasts every transaction and signed transfer begun before the fence committed.
 */
export async function refuseDeletedOrganization(
  scope: TransactionScope,
  organizationId: string,
): Promise<void> {
  if (await isDeletedOrganization(scope, organizationId)) throw new AttachmentOrganizationDeleted();
}

/** Records the permanent fence once; a repeated fence changes nothing. */
export async function fenceDeletedOrganization(
  scope: TransactionScope,
  organizationId: string,
): Promise<void> {
  const id = requireTenant(scope, organizationId);
  await scope.db
    .insert(attachmentOrganizationTombstones)
    .values({ organizationId: id })
    .onConflictDoNothing();
}

/**
 * Predicate of a system discovery statement that skips the rows of an organization deleted for
 * good, so the sweeps leave its rows to the erasure instead of failing on its fence.
 *
 * @param organizationId - The `organization_id` column of the scanned table.
 * @returns A condition to place before the `limit` of the statement.
 */
export function liveOrganization(organizationId: AnyColumn): SQL {
  return sql`not exists (select from ${attachmentOrganizationTombstones} where ${attachmentOrganizationTombstones.organizationId} = ${organizationId})`;
}

/** Whether the organization is fenced, read in its tenant transaction. */
export async function isDeletedOrganization(
  scope: TransactionScope,
  organizationId: string,
): Promise<boolean> {
  const id = requireTenant(scope, organizationId);
  const rows = await scope.db
    .select({ organizationId: attachmentOrganizationTombstones.organizationId })
    .from(attachmentOrganizationTombstones)
    .where(eq(attachmentOrganizationTombstones.organizationId, id))
    .limit(1);
  return rows.length > 0;
}
