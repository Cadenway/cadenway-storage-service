import type { IntakeAttachmentIdentity } from '../../../../models/intake-attachment/intake-attachment-identity.model.js';
import type { IntakeErasureBatch } from '../../../../models/organization-erasure/intake-erasure-batch.model.js';

/**
 * Fence and erasure of the rows of an organization deleted for good. Each method runs in the
 * tenant transaction of the organization of the context, joining the caller's when there is one,
 * except the reconciliation cleanup, which runs in a system transaction.
 */
export interface AttachmentOrganizationErasure {
  // #region Methods
  /** Records the permanent fence once; a repeated fence changes nothing. */
  fence(organizationId: string): Promise<void>;

  /** Whether the organization is fenced. */
  isFenced(organizationId: string): Promise<boolean>;

  /** Reads at most `limit` Intake reservations of the organization with their opaque keys. */
  listIntakeBatch(organizationId: string, limit: number): Promise<IntakeErasureBatch>;

  /** Deletes those reservations with their candidates and signing claims. */
  deleteIntakeAttachments(
    organizationId: string,
    attachments: readonly IntakeAttachmentIdentity[],
  ): Promise<void>;

  /**
   * Deletes at most `limit` attachment facts of the outbox the relay will never send again, or
   * else rows of the first attachment table of the organization that still has some, children
   * before parents; the organization fence is kept.
   *
   * @returns The rows deleted, 0 once nothing is left.
   */
  deleteRecords(organizationId: string, limit: number): Promise<number>;

  /** Whether an attachment fact of the organization still awaits the relay. */
  hasUnsentFacts(organizationId: string): Promise<boolean>;

  /** Removes the organization from the retries of the entitlement reconciliation. */
  forgetEntitlementRetry(organizationId: string): Promise<void>;
  // #endregion
}
