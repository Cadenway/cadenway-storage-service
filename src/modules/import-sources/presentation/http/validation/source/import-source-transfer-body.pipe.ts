import { SignImportSourceTransferInternalBody } from '@cadenway/contracts/validators/internal/storage-service';
import { ProblemException, ZodValidationPipe } from '@cadenway/nest-common';
import type { ArgumentMetadata } from '@nestjs/common';

/** Classifies a well-formed declaration refused only for its size or its media type. */
function declarationRefusal(value: unknown): string | null {
  const checked = SignImportSourceTransferInternalBody.safeParse(value);
  if (checked.success || typeof value !== 'object' || value === null) return null;
  const issues = checked.error.issues;
  const policyIssues = issues.filter(
    (issue) =>
      (issue.path[0] === 'sizeBytes' && issue.code === 'too_big') ||
      (issue.path[0] === 'contentType' &&
        issue.code === 'invalid_value' &&
        'contentType' in value &&
        typeof value.contentType === 'string' &&
        value.contentType.length > 0),
  );
  if (policyIssues.length === 0 || policyIssues.length !== issues.length) return null;
  return policyIssues.some((issue) => issue.path[0] === 'sizeBytes')
    ? 'import-source.file-too-large'
    : 'import-source.unsupported-type';
}

/**
 * Applies the published strict body and answers `422 import-source.file-too-large` above 20 MiB
 * and `422 import-source.unsupported-type` for another media type, per
 * `signImportSourceTransferInternal`; other malformed bodies keep the common `400 request.invalid`.
 */
export class ImportSourceTransferBodyPipe extends ZodValidationPipe {
  // #region Constructor
  /** Binds the installed contract. */
  public constructor() {
    super(SignImportSourceTransferInternalBody);
  }
  // #endregion

  // #region Methods
  /** Validates the body and classifies the two declaration refusals. */
  public override transform(value: unknown, metadata: ArgumentMetadata): unknown {
    try {
      return super.transform(value, metadata);
    } catch (error) {
      const code = declarationRefusal(value);
      if (code !== null) throw new ProblemException({ status: 422, code });
      throw error;
    }
  }
  // #endregion
}
