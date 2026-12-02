import type { ImportSourceDeclaration } from '../../../../../domain/value-objects/source/import-source-declaration.value-object.js';

/** The verified organization and uploader, the reserved declaration and optional cancellation. */
export interface SignImportSourceTransferInput extends ImportSourceDeclaration {
  // #region Properties
  /** Aborts the signing when the request is abandoned. */
  readonly signal?: AbortSignal;
  // #endregion
}
