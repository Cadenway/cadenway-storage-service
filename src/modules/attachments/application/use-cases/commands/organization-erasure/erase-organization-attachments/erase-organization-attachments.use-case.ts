import { AttachmentFactsUnsent } from '../../../../models/organization-erasure/attachment-facts-unsent.model.js';
import type { AttachmentOrganizationObjectEraser } from '../../../../ports/outbound/object-storage/organization-erasure/attachment-organization-object-eraser.port.js';
import type { AttachmentOrganizationErasure } from '../../../../ports/outbound/persistence/organization-erasure/attachment-organization-erasure.port.js';
import type { EraseOrganizationAttachmentsInput } from './erase-organization-attachments.input.js';
import type { EraseOrganizationAttachmentsOutput } from './erase-organization-attachments.output.js';

/**
 * Intake reservations whose keys are erased per step. A key is erased within ten seconds, so a step
 * stays well inside the five-minute lease the caller extends between steps.
 */
const INTAKE_BATCH = 5;

/** Rows deleted per step. */
const RECORD_BATCH = 500;

/**
 * Erases the attachments of a fenced organization one bounded, idempotent step at a time: what is
 * left in the bucket and in the tables is the progress, so a step repeated after a crash erases
 * nothing twice and skips nothing. Object storage is called outside any transaction, and the rows
 * that name an object are deleted only after it is erased. No fact is emitted per erased item.
 */
export class EraseOrganizationAttachments {
  // #region Constructor
  /** Binds the tenant row store and the object eraser. */
  public constructor(
    private readonly store: Omit<AttachmentOrganizationErasure, 'fence'>,
    private readonly objects: AttachmentOrganizationObjectEraser,
  ) {}
  // #endregion

  // #region Methods
  /** Advances one step of the phase and reports whether the phase is complete. */
  public async execute(
    input: EraseOrganizationAttachmentsInput,
  ): Promise<EraseOrganizationAttachmentsOutput> {
    const { organizationId, signal } = input;
    if (!(await this.store.isFenced(organizationId))) {
      throw new Error('Only an organization fenced as deleted is erased.');
    }
    signal.throwIfAborted();
    switch (input.phase) {
      case 'objects':
        return { done: await this.objects.eraseOrganizationObjects(organizationId, signal) };
      case 'intake-objects': {
        const { reservations } = await this.store.listIntakeBatch(organizationId, INTAKE_BATCH);
        if (reservations.length === 0) return { done: true };
        for (const { attachment, objectKeys } of reservations) {
          for (const objectKey of objectKeys) {
            signal.throwIfAborted();
            await this.objects.eraseIntakeObjectHistory(organizationId, objectKey, signal);
          }
          // Saved per reservation, so a lost lease or a failure repeats one reservation at most.
          await this.store.deleteIntakeAttachments(organizationId, [attachment]);
        }
        return { done: false };
      }
      case 'records': {
        if ((await this.store.deleteRecords(organizationId, RECORD_BATCH)) > 0) {
          return { done: false };
        }
        // No payload of the organization survives the erasure: it waits for the relay.
        if (await this.store.hasUnsentFacts(organizationId)) throw new AttachmentFactsUnsent();
        await this.store.forgetEntitlementRetry(organizationId);
        return { done: true };
      }
    }
  }
  // #endregion
}
