import { AttachmentRefusal } from './attachment-refusal.model.js';

/**
 * The organization of the transaction was deleted for good. A route answers it as an unknown
 * attachment; an event handler acknowledges the delivery without effect, since every later event
 * of a deleted organization is dropped.
 */
export class AttachmentOrganizationDeleted extends AttachmentRefusal {
  // #region Constructor
  /** Keeps the stable `not-found` answer of the routes. */
  public constructor() {
    super('not-found');
    this.name = 'AttachmentOrganizationDeleted';
  }
  // #endregion

  // #region Methods
  /**
   * Applies an event effect, and drops it when its organization was deleted for good: the fence
   * refused the transaction before any write, so the delivery is acknowledged without effect.
   *
   * @param apply - The idempotent effect of the delivery.
   * @returns The result of the effect, or `null` when the delivery was dropped.
   */
  public static async dropDelivery<T>(apply: () => Promise<T>): Promise<T | null> {
    try {
      return await apply();
    } catch (error) {
      if (error instanceof AttachmentOrganizationDeleted) return null;
      throw error;
    }
  }
  // #endregion
}
