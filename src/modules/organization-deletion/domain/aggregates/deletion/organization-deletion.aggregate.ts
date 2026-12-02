import { OrganizationDeletionError } from '../../errors/deletion/organization-deletion.error.js';
import type { OrganizationDeletionSnapshot } from '../../value-objects/deletion/organization-deletion-snapshot.value-object.js';

/**
 * Delay between the final deletion and the start of the erasure, in milliseconds. It outlasts
 * every write an operation admitted before the fence can still make: a signed upload lasts five
 * minutes (plus fifteen seconds for the local one-shot transfer) and an object copy ten seconds,
 * so no object or row appears after the erasure passed it. Decision of this service.
 */
export const ERASURE_DELAY_MS = 10 * 60_000;

/** Whether a sequence is one organization-service can send. */
function requireSequence(sequence: number): void {
  if (!Number.isSafeInteger(sequence) || sequence < 1) {
    throw new OrganizationDeletionError('invalid-sequence');
  }
}

/**
 * Deletion state of one organization, ordered by `deletionSequence`
 * (`asyncapi/organization-service.yaml` of `@cadenway/contracts` 0.56.0, "Ordering of the
 * deletion events"): a scheduling or a cancellation applies only when its sequence is greater than
 * the highest applied, and `organization.deleted.v1` is final and wins whatever was applied, after
 * which every event of the organization is dropped. Storage has no state effect of its own on a
 * scheduling or a cancellation: it records them by sequence, and erases its data on the deletion.
 */
export class OrganizationDeletion {
  // #region Constructor
  /** Keeps a validated state. */
  private constructor(private readonly state: OrganizationDeletionSnapshot) {}
  // #endregion

  // #region Properties
  /** Returns the state to persist. */
  public get snapshot(): OrganizationDeletionSnapshot {
    return { ...this.state };
  }

  /** Whether the organization is deleted for good. */
  public get deleted(): boolean {
    return this.state.status === 'deleted';
  }
  // #endregion

  // #region Methods
  /** Restores a persisted state, refusing an impossible one. */
  public static restore(snapshot: OrganizationDeletionSnapshot): OrganizationDeletion {
    const deleted = snapshot.status === 'deleted';
    if (
      !Number.isSafeInteger(snapshot.deletionSequence) ||
      snapshot.deletionSequence < 0 ||
      (snapshot.deletionSequence === 0 && !deleted) ||
      deleted !== (snapshot.deletedAt !== null) ||
      deleted !== (snapshot.eraseAfter !== null)
    ) {
      throw new OrganizationDeletionError('invalid-state');
    }
    return new OrganizationDeletion({ ...snapshot });
  }

  /** Records the first scheduling or cancellation seen for an organization. */
  public static observe(
    organizationId: string,
    status: 'scheduled' | 'cancelled',
    deletionSequence: number,
  ): OrganizationDeletion {
    requireSequence(deletionSequence);
    return OrganizationDeletion.restore({
      organizationId: organizationId.toLowerCase(),
      status,
      deletionSequence,
      deletedAt: null,
      eraseAfter: null,
    });
  }

  /** Records a final deletion seen before any other transition of the organization. */
  public static deletedFirst(
    organizationId: string,
    deletionSequence: number | null,
    deletedAt: Date,
    observedAt: Date,
  ): OrganizationDeletion {
    if (deletionSequence !== null) requireSequence(deletionSequence);
    return OrganizationDeletion.restore({
      organizationId: organizationId.toLowerCase(),
      status: 'deleted',
      deletionSequence: deletionSequence ?? 0,
      deletedAt,
      eraseAfter: new Date(observedAt.getTime() + ERASURE_DELAY_MS),
    });
  }

  /**
   * Applies a scheduling or a cancellation newer than the highest applied.
   *
   * @returns The new state, or `null` when the transition is older, a duplicate, or follows the
   *   final deletion, and changes nothing.
   */
  public transition(
    status: 'scheduled' | 'cancelled',
    deletionSequence: number,
  ): OrganizationDeletion | null {
    requireSequence(deletionSequence);
    if (this.deleted || deletionSequence <= this.state.deletionSequence) return null;
    return OrganizationDeletion.restore({ ...this.state, status, deletionSequence });
  }

  /**
   * Applies the final deletion, whatever sequence was applied before; the erasure starts after
   * `ERASURE_DELAY_MS`.
   *
   * @returns The deleted state, or `null` when the organization is already deleted.
   */
  public delete(
    deletionSequence: number | null,
    deletedAt: Date,
    observedAt: Date,
  ): OrganizationDeletion | null {
    if (deletionSequence !== null) requireSequence(deletionSequence);
    if (this.deleted) return null;
    return OrganizationDeletion.restore({
      ...this.state,
      status: 'deleted',
      deletionSequence: Math.max(this.state.deletionSequence, deletionSequence ?? 0),
      deletedAt,
      eraseAfter: new Date(observedAt.getTime() + ERASURE_DELAY_MS),
    });
  }
  // #endregion
}
