/** A scheduling or a cancellation of the deletion of an organization. */
export interface RecordOrganizationDeletionTransitionInput {
  // #region Properties
  /** The organization of the delivery. */
  readonly organizationId: string;

  /** `scheduled` for `organization.deletion-scheduled.v1`, `cancelled` for its cancellation. */
  readonly status: 'scheduled' | 'cancelled';

  /** The `deletionSequence` of the event. */
  readonly deletionSequence: number;
  // #endregion
}
