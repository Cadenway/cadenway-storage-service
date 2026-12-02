import type { SystemTransactionRunner } from '@cadenway/nest-common/database';
import { sql } from 'drizzle-orm';

import type { OrganizationErasureClaim } from '../../../../../application/models/deletion/organization-erasure-claim.model.js';
import type { OrganizationErasurePhase } from '../../../../../application/models/deletion/organization-erasure-phase.model.js';
import type { OrganizationErasureQueue } from '../../../../../application/ports/outbound/persistence/deletion/organization-erasure-queue.port.js';
import { organizationDeletions } from '../../schemas/deletion/organization-deletions.schema.js';

/** Lease of one organization's erasure; each saved step extends it. */
const LEASE = sql.raw(`interval '5 minutes'`);

/** Wait before a failed organization is taken again. */
const BACKOFF = sql.raw(`interval '1 minute'`);

/**
 * Leases due erasures in short system transactions, on the partial index of the deleted
 * organizations not yet erased. A write under a lost lease changes nothing and reports it.
 */
export class DrizzleOrganizationErasureQueue implements OrganizationErasureQueue {
  // #region Constructor
  /** Binds the system runner. */
  public constructor(private readonly system: SystemTransactionRunner) {}
  // #endregion

  // #region Methods
  /**
   * Leases the due organization that waited longest and that no live lease or backoff holds: an
   * organization given back at the end of its turn waits behind every other due one.
   */
  public claimNext(): Promise<OrganizationErasureClaim | null> {
    return this.system.run(async ({ db }) => {
      const result = await db.execute<{
        organizationId: string;
        leaseId: string;
        phase: OrganizationErasurePhase;
      }>(sql`
        update ${organizationDeletions}
        set lease_id = uuidv7(), leased_until = clock_timestamp() + ${LEASE}
        where organization_id = (
          select organization_id from ${organizationDeletions}
          where status = 'deleted' and erased_at is null and erase_after <= clock_timestamp()
            and (leased_until is null or leased_until <= clock_timestamp())
          order by coalesce(leased_until, erase_after), organization_id
          limit 1
          for update skip locked
        )
        returning organization_id::text as "organizationId", lease_id::text as "leaseId",
          erasure_phase as phase`);
      return result.rows[0] ?? null;
    });
  }

  /** Saves the phase to resume under the live lease and extends it. */
  public advance(
    claim: OrganizationErasureClaim,
    phase: OrganizationErasurePhase,
  ): Promise<boolean> {
    return this.write(
      claim,
      sql`erasure_phase = ${phase}, leased_until = clock_timestamp() + ${LEASE}`,
    );
  }

  /** Records the completed erasure under the live lease. */
  public finish(claim: OrganizationErasureClaim): Promise<boolean> {
    return this.write(
      claim,
      sql`erasure_phase = 'done', erased_at = clock_timestamp(), lease_id = null, leased_until = null`,
    );
  }

  /** Ends the lease, sending the organization behind the others, after a backoff on failure. */
  public async release(claim: OrganizationErasureClaim, backoff: boolean): Promise<void> {
    await this.system.run(async ({ db }) => {
      await db.execute(sql`
        update ${organizationDeletions}
        set lease_id = null,
          leased_until = clock_timestamp() + ${backoff ? BACKOFF : sql.raw(`interval '0 seconds'`)}
        where organization_id = ${claim.organizationId}::uuid and lease_id = ${claim.leaseId}::uuid`);
    });
  }

  private write(claim: OrganizationErasureClaim, set: ReturnType<typeof sql>): Promise<boolean> {
    return this.system.run(async ({ db }) => {
      const result = await db.execute(sql`
        update ${organizationDeletions} set ${set}
        where organization_id = ${claim.organizationId}::uuid and lease_id = ${claim.leaseId}::uuid
          and leased_until > clock_timestamp()`);
      return (result.rowCount ?? 0) === 1;
    });
  }
  // #endregion
}
