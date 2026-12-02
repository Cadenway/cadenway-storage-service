import { CONFIG, ProblemException } from '@cadenway/nest-common';
import { Inject, Injectable, type CanActivate } from '@nestjs/common';

/**
 * Answers `503 storage.unavailable` on every import-source route while `STORAGE_IMPORTS_ENABLED`
 * is off. It runs after the internal token guard, so an unauthenticated call still answers 401.
 */
@Injectable()
export class ImportSourcesEnabledGuard implements CanActivate {
  // #region Constructor
  /** Reads the validated switch. */
  public constructor(
    @Inject(CONFIG) private readonly config: { readonly STORAGE_IMPORTS_ENABLED: boolean },
  ) {}
  // #endregion

  // #region Methods
  /** Lets the request through only while the switch is on. */
  public canActivate(): boolean {
    if (!this.config.STORAGE_IMPORTS_ENABLED) {
      throw new ProblemException({ status: 503, code: 'storage.unavailable' });
    }
    return true;
  }
  // #endregion
}
