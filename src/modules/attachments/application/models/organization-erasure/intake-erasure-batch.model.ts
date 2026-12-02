import type { IntakeAttachmentIdentity } from '../intake-attachment/intake-attachment-identity.model.js';

/** One bounded page of the Intake reservations of a deleted organization and their opaque keys. */
export interface IntakeErasureBatch {
  // #region Properties
  /**
   * Each reservation with the opaque `intake/` keys of its staging object and candidates, outside
   * the organization prefix; a reservation is deleted once its keys are erased.
   */
  readonly reservations: readonly {
    readonly attachment: IntakeAttachmentIdentity;
    readonly objectKeys: readonly string[];
  }[];
  // #endregion
}
