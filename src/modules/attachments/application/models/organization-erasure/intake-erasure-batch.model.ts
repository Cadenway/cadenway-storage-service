import type { IntakeAttachmentIdentity } from '../intake-attachment/intake-attachment-identity.model.js';

/** One bounded page of the Intake reservations of a deleted organization and their opaque keys. */
export interface IntakeErasureBatch {
  // #region Properties
  /** Reservations erased together once their keys are gone. */
  readonly attachments: readonly IntakeAttachmentIdentity[];

  /** Opaque `intake/` staging keys of those reservations, outside the organization prefix. */
  readonly objectKeys: readonly string[];
  // #endregion
}
