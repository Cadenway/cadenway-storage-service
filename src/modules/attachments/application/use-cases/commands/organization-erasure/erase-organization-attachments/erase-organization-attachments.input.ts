import type { AttachmentErasurePhase } from '../../../../models/organization-erasure/attachment-erasure-phase.model.js';

/** One bounded step of the erasure of a fenced organization. */
export interface EraseOrganizationAttachmentsInput {
  // #region Properties
  /** The organization of the tenant context, fenced beforehand. */
  readonly organizationId: string;

  /** The step to advance. */
  readonly phase: AttachmentErasurePhase;

  /** Stops object storage calls when the job is cancelled. */
  readonly signal: AbortSignal;
  // #endregion
}
