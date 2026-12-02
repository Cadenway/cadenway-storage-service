import { runWithOrganizationContext } from '@cadenway/nest-common';
import { Logger, type OnApplicationBootstrap } from '@nestjs/common';

import type { ReconcileImportSourceFences } from '../../../../application/use-cases/commands/deletion/reconcile-import-source-fences/reconcile-import-source-fences.use-case.js';

/** Budget of the start-up reconciliation. */
const BUDGET_MS = 60_000;

/** Binds tenant work to the organization of a row read from Storage's own database. */
function inDeletedOrganization<T>(organizationId: string, work: () => Promise<T>): Promise<T> {
  return runWithOrganizationContext(
    { organizationId, actor: { type: 'system', id: null }, role: null, scopes: [] },
    work,
  );
}

/**
 * Confirms at start-up, before the service accepts requests, the import fence of every
 * organization recorded as deleted for good, whatever `STORAGE_ORGANIZATION_DELETION_ENABLED` says:
 * deletions recorded before Import sources existed, or by an older replica after a rollback, get
 * their fence and the erasure of their import objects. A failure stops the start-up.
 */
export class ReconcileImportSourceFencesHandler implements OnApplicationBootstrap {
  // #region Properties
  /** Reports counts only, never an organization. */
  private readonly logger = new Logger(ReconcileImportSourceFencesHandler.name);
  // #endregion

  // #region Constructor
  /** Binds the reconciliation. */
  public constructor(private readonly reconcile: Pick<ReconcileImportSourceFences, 'execute'>) {}
  // #endregion

  // #region Methods
  /** Runs the reconciliation once. */
  public async onApplicationBootstrap(): Promise<void> {
    const counts = await this.reconcile.execute({
      signal: AbortSignal.timeout(BUDGET_MS),
      inOrganization: inDeletedOrganization,
    });
    if (counts.organizations > 0)
      this.logger.log(counts, 'Import fences of deleted organizations confirmed');
  }
  // #endregion
}
