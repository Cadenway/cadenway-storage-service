/** Whether the transition changed the recorded state. */
export interface RecordOrganizationDeletionTransitionOutput {
  // #region Properties
  /** `false` for an older or duplicate transition, or one after the final deletion. */
  readonly applied: boolean;
  // #endregion
}
