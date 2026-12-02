/** The final deletion of an organization, from its event or from the deleted organizations. */
export interface ApplyOrganizationDeletionInput {
  // #region Properties
  /** The organization of the tenant context. */
  readonly organizationId: string;

  /** The `deletionSequence` of the event, `null` when found in the deleted organizations. */
  readonly deletionSequence: number | null;

  /** When the final deletion committed. */
  readonly deletedAt: Date;
  // #endregion
}
