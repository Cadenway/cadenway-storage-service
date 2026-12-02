import { DomainError } from './domain.error.js';

/** A deletion state or transition outside the contract of the deletion events. */
export class OrganizationDeletionError extends DomainError {
  // #region Constructor
  /** Names the refused input without any organization data. */
  public constructor(public readonly reason: 'invalid-sequence' | 'invalid-state') {
    super(reason);
    this.name = 'OrganizationDeletionError';
  }
  // #endregion
}
