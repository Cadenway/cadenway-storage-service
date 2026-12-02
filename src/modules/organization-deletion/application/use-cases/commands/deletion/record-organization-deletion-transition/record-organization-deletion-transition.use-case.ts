import { OrganizationDeletion } from '../../../../../domain/aggregates/deletion/organization-deletion.aggregate.js';
import type { OrganizationDeletionUnitOfWork } from '../../../../ports/outbound/transactions/deletion/organization-deletion-unit-of-work.port.js';
import type { RecordOrganizationDeletionTransitionInput } from './record-organization-deletion-transition.input.js';
import type { RecordOrganizationDeletionTransitionOutput } from './record-organization-deletion-transition.output.js';

/**
 * Records a scheduling or a cancellation by `deletionSequence`, under the lock of the organization,
 * in the delivery transaction. Storage stops nothing itself: the membership proof of
 * organization-service already refuses the organization during the grace period. Idempotent.
 */
export class RecordOrganizationDeletionTransition {
  // #region Constructor
  /** Binds the tenant transaction. */
  public constructor(private readonly work: OrganizationDeletionUnitOfWork) {}
  // #endregion

  // #region Methods
  /** Saves the transition only when it is newer than the state. */
  public execute(
    input: RecordOrganizationDeletionTransitionInput,
  ): Promise<RecordOrganizationDeletionTransitionOutput> {
    return this.work.run(input.organizationId, async (store) => {
      const current = await store.lock();
      const next =
        current === null
          ? OrganizationDeletion.observe(input.organizationId, input.status, input.deletionSequence)
          : current.transition(input.status, input.deletionSequence);
      if (next === null) return { applied: false };
      await store.save(next);
      return { applied: true };
    });
  }
  // #endregion
}
