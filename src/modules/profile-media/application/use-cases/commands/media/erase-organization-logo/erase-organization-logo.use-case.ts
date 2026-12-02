import type { ProfileMediaOrganizationEraser } from '../../../../ports/outbound/object-storage/media/profile-media-organization-eraser.port.js';
import type { ProfileMediaOrganizationErasure } from '../../../../ports/outbound/persistence/media/profile-media-organization-erasure.port.js';
import type { EraseOrganizationLogoInput } from './erase-organization-logo.input.js';
import type { EraseOrganizationLogoOutput } from './erase-organization-logo.output.js';

/**
 * Ledger objects erased per step. An object and its proof are erased within ten seconds, so a step
 * stays well inside the five-minute lease the caller extends between steps.
 */
const OBJECT_BATCH = 10;

/** Receipts or uploads deleted per step. */
const RESERVATION_BATCH = 500;

/**
 * Erases the logo media of an organization deleted for good, one bounded, idempotent step at a
 * time: the objects of every upload, the derivative in use included, with their restore proofs and
 * every version, then the receipts and uploads. A ledger row is deleted only after its object is
 * erased, one object at a time, so a step repeated after a crash skips nothing. The owner row keeps the deletion fence,
 * which refuses any later transfer, preparation or owner fact.
 */
export class EraseOrganizationLogo {
  // #region Constructor
  /** Binds the tenant records and the object eraser. */
  public constructor(
    private readonly store: ProfileMediaOrganizationErasure,
    private readonly objects: ProfileMediaOrganizationEraser,
  ) {}
  // #endregion

  // #region Methods
  /** Advances one step and reports whether nothing is left. */
  public async execute(input: EraseOrganizationLogoInput): Promise<EraseOrganizationLogoOutput> {
    const { organizationId, signal } = input;
    if (!(await this.store.isDeleted(organizationId))) {
      throw new Error('Only the logo of an organization fenced as deleted is erased.');
    }
    signal.throwIfAborted();
    const objects = await this.store.listObjects(organizationId, OBJECT_BATCH);
    if (objects.length > 0) {
      for (const object of objects) {
        signal.throwIfAborted();
        await this.objects.eraseLogoObject(organizationId, object, signal);
        // Saved per object, so a lost lease or a failure repeats one object at most.
        await this.store.deleteObjects(organizationId, [object]);
      }
      return { done: false };
    }
    return { done: (await this.store.deleteReservations(organizationId, RESERVATION_BATCH)) === 0 };
  }
  // #endregion
}
