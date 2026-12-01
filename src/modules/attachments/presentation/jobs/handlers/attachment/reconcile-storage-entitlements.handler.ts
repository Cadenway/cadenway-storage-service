import { runWithOrganizationContext } from '@cadenway/nest-common';
import type { Job, JobScheduler, JobWorkerRegistry } from '@cadenway/nest-jobs/runtime';
import { Logger, type OnApplicationBootstrap } from '@nestjs/common';

import type { ReconcileStorageEntitlements } from '../../../../application/use-cases/commands/attachment/reconcile-storage-entitlements/reconcile-storage-entitlements.use-case.js';

/** Binds tenant work to an organization read from Storage's own projection. */
function inProjectedOrganization<T>(organizationId: string, work: () => Promise<T>): Promise<T> {
  return runWithOrganizationContext(
    { organizationId, actor: { type: 'system', id: null }, role: null, scopes: [] },
    work,
  );
}

/**
 * Schedules the reconciliation of the byte entitlements with Billing every ten minutes in UTC,
 * while `STORAGE_ENTITLEMENT_RECONCILIATION_ENABLED` is on. An organization passed over (Billing
 * confirmed nothing, or applying failed) is logged by id only, at `warn`, and visited again on the
 * next pass; the run itself succeeds, so one organization never holds the others back.
 */
export class ReconcileStorageEntitlementsHandler implements OnApplicationBootstrap {
  // #region Properties
  /** Reports counts and organization ids, never a limit, a plan or a Billing answer. */
  private readonly logger = new Logger(ReconcileStorageEntitlementsHandler.name);
  // #endregion

  // #region Constructor
  /** Binds the system job to the reconciliation command. */
  public constructor(
    private readonly workers: JobWorkerRegistry,
    private readonly scheduler: JobScheduler,
    private readonly reconcile: Pick<ReconcileStorageEntitlements, 'execute'>,
    private readonly queue: string,
    private readonly enabled: boolean,
  ) {}
  // #endregion

  // #region Methods
  /** Registers the schedule and the worker when the deployment enables the reconciliation. */
  public async onApplicationBootstrap(): Promise<void> {
    if (!this.enabled) return;
    await this.scheduler.schedule(this.queue, '*/10 * * * *', {
      key: 'ten-minutes',
      timeZone: 'UTC',
    });
    await this.workers.work(this.queue, (job: Job) => this.handle(job));
  }

  /** Runs only system jobs and logs the organizations passed over by id. */
  public async handle(job: Job): Promise<void> {
    if (job.organizationId !== null) {
      throw new Error('Storage entitlement reconciliation requires a system job.');
    }
    const outcome = await this.reconcile.execute({
      signal: job.signal,
      inOrganization: inProjectedOrganization,
    });
    if (outcome.failedOrganizationIds.length > 0 || outcome.anomalousOrganizationIds.length > 0) {
      this.logger.warn(outcome, 'Storage entitlement reconciliation passed organizations over');
    } else if (outcome.applied > 0) {
      this.logger.log(outcome, 'Storage entitlements reconciled');
    }
  }
  // #endregion
}
