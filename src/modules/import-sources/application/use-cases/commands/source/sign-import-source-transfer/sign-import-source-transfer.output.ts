import type { ImportSourceCapability } from '../../../../models/source/import-source-capability.model.js';

/** The original signed transfer, identical on every authorized repeat. */
export interface SignImportSourceTransferOutput {
  // #region Properties
  /** Signed multipart capability. */
  readonly capability: ImportSourceCapability;
  // #endregion
}
