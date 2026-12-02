/**
 * The erasure of a deleted organization cannot complete yet: a fact of it still awaits the relay
 * (`pending` or `leased` in the outbox). The caller retries after a backoff, once the relay has
 * sent it or given it up, and the next step deletes it.
 */
export class AttachmentFactsUnsent extends Error {
  // #region Constructor
  /** Names the wait without any organization data. */
  public constructor() {
    super('Attachment facts of the deleted organization still await the relay.');
    this.name = 'AttachmentFactsUnsent';
  }
  // #endregion
}
