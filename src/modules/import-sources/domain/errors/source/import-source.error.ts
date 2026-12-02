import { DomainError } from './domain.error.js';

/** Carries a refusal without file contents, object locations or signed fields. */
export class ImportSourceError extends DomainError {
  // #region Constructor
  /** Constructs a reason that presentation maps to the installed Storage contract. */
  public constructor(
    public readonly reason:
      | 'invalid-state'
      | 'not-found'
      | 'file-too-large'
      | 'unsupported-type'
      | 'key-reused'
      | 'upload-expired'
      | 'upload-not-ready'
      | 'upload-metadata-mismatch',
  ) {
    super(reason);
    this.name = 'ImportSourceError';
  }
  // #endregion
}
