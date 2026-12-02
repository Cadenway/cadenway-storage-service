import type { TransactionScope } from '@cadenway/nest-common/database';
import { eq, sql } from 'drizzle-orm';

import type { OrganizationDeletionTransaction } from '../../../../../application/models/deletion/organization-deletion-transaction.model.js';
import { OrganizationDeletion } from '../../../../../domain/aggregates/deletion/organization-deletion.aggregate.js';
import type { OrganizationDeletionStatus } from '../../../../../domain/value-objects/deletion/organization-deletion-status.value-object.js';
import { organizationDeletions } from '../../schemas/deletion/organization-deletions.schema.js';

/** Reads and writes the deletion state of the organization of its tenant transaction. */
export class DrizzleOrganizationDeletionTransaction implements OrganizationDeletionTransaction {
  // #region Properties
  /** Canonical organization of the transaction. */
  private readonly organizationId: string;
  // #endregion

  // #region Constructor
  /** Requires the tenant scope of the organization. */
  public constructor(
    private readonly scope: TransactionScope,
    organizationId: string,
  ) {
    const id = organizationId.toLowerCase();
    if (scope.kind !== 'tenant' || scope.organizationId?.toLowerCase() !== id) {
      throw new Error('The deletion state requires the tenant scope of its organization.');
    }
    this.organizationId = id;
  }
  // #endregion

  // #region Methods
  /**
   * Takes the transaction lock of the organization's deletion state, which exists before its row,
   * so the three consumers serialize even on the first event, then reads the row.
   */
  public async lock(): Promise<OrganizationDeletion | null> {
    await this.scope.db.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${'organization-deletion:' + this.organizationId}, 0))`,
    );
    const [row] = await this.scope.db
      .select()
      .from(organizationDeletions)
      .where(eq(organizationDeletions.organizationId, this.organizationId));
    if (row === undefined) return null;
    return OrganizationDeletion.restore({
      organizationId: row.organizationId,
      status: row.status as OrganizationDeletionStatus,
      deletionSequence: row.deletionSequence,
      deletedAt: row.deletedAt,
      eraseAfter: row.eraseAfter,
    });
  }

  /** Upserts the state; a newly deleted organization starts its erasure at the first phase. */
  public async save(deletion: OrganizationDeletion): Promise<void> {
    const state = deletion.snapshot;
    if (state.organizationId !== this.organizationId) {
      throw new Error('The deletion state belongs to another organization.');
    }
    const values = {
      status: state.status,
      deletionSequence: state.deletionSequence,
      deletedAt: state.deletedAt,
      eraseAfter: state.eraseAfter,
      erasurePhase: deletion.deleted ? 'attachment-objects' : null,
    };
    await this.scope.db
      .insert(organizationDeletions)
      .values({ organizationId: this.organizationId, ...values })
      .onConflictDoUpdate({ target: organizationDeletions.organizationId, set: values });
  }
  // #endregion
}
