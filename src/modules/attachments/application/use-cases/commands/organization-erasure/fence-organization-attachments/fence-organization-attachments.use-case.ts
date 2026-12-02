import type { AttachmentOrganizationErasure } from '../../../../ports/outbound/persistence/organization-erasure/attachment-organization-erasure.port.js';
import type { FenceOrganizationAttachmentsInput } from './fence-organization-attachments.input.js';
import type { FenceOrganizationAttachmentsOutput } from './fence-organization-attachments.output.js';

/**
 * Fences an organization deleted for good, in the tenant transaction of the caller: from its
 * commit, no upload, completion, verification, Task decision, task purge or Billing snapshot of
 * the organization writes a row. Idempotent.
 */
export class FenceOrganizationAttachments {
  // #region Constructor
  /** Binds the fence store. */
  public constructor(private readonly store: Pick<AttachmentOrganizationErasure, 'fence'>) {}
  // #endregion

  // #region Methods
  /** Records the fence once. */
  public async execute(
    input: FenceOrganizationAttachmentsInput,
  ): Promise<FenceOrganizationAttachmentsOutput> {
    await this.store.fence(input.organizationId);
    return undefined;
  }
  // #endregion
}
