import type { ImportSourceContent } from '../../../../models/source/import-source-content.model.js';

/** The verified, immutable bytes of the import file. */
export interface ReadImportSourceOutput {
  // #region Properties
  /** Stream of exactly the declared length. */
  readonly content: ImportSourceContent;
  // #endregion
}
