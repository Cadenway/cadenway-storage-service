import { OrganizationDeletion } from '../../../../../domain/aggregates/deletion/organization-deletion.aggregate.js';
import type { OrganizationDeletionClock } from '../../../../ports/outbound/runtime/deletion/organization-deletion-clock.port.js';
import type { OrganizationDataFence } from '../../../../ports/outbound/storage/deletion/organization-data-fence.port.js';
import type { OrganizationDeletionUnitOfWork } from '../../../../ports/outbound/transactions/deletion/organization-deletion-unit-of-work.port.js';
import type { ApplyOrganizationDeletionInput } from './apply-organization-deletion.input.js';
import type { ApplyOrganizationDeletionOutput } from './apply-organization-deletion.output.js';

/**
 * Records the final deletion of an organization, whatever was applied before, and fences its
 * attachments and its logo in the same tenant transaction: the tombstone and the fences commit
 * together, and the erasure becomes due after its delay. Idempotent: a repeated deletion, from a
 * redelivery or from the recovery, changes nothing.
 */
export class ApplyOrganizationDeletion {
  // #region Constructor
  /** Binds the tenant transaction, the fences of the other modules and the clock. */
  public constructor(
    private readonly work: OrganizationDeletionUnitOfWork,
    private readonly fences: OrganizationDataFence,
    private readonly clock: OrganizationDeletionClock,
  ) {}
  // #endregion

  // #region Methods
  /** Records the tombstone and the fences once. */
  public execute(input: ApplyOrganizationDeletionInput): Promise<ApplyOrganizationDeletionOutput> {
    return this.work.run(input.organizationId, async (store) => {
      const observedAt = this.clock.now();
      const current = await store.lock();
      const next =
        current === null
          ? OrganizationDeletion.deletedFirst(
              input.organizationId,
              input.deletionSequence,
              input.deletedAt,
              observedAt,
            )
          : current.delete(input.deletionSequence, input.deletedAt, observedAt);
      if (next === null) return { applied: false };
      await store.save(next);
      await this.fences.fence(input.organizationId);
      return { applied: true };
    });
  }
  // #endregion
}
