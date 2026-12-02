import { runWithOrganizationContext } from '@cadenway/nest-common';
import type { Job, JobScheduler, JobWorkerRegistry } from '@cadenway/nest-jobs/runtime';
import { Logger, type OnApplicationBootstrap } from '@nestjs/common';

import type { ReconcileStorageEntitlements } from '../../../../application/use-cases/commands/attachment/reconcile-storage-entitlements/reconcile-storage-entitlements.use-case.js';

/** The key of the persisted schedule, which the disabled deployment removes by it. */
const SCHEDULE_KEY = 'ten-minutes';

/**
 * How long a run takes new work: well inside the 300 s expiry of its queue
 * (`src/config/job-queues.ts`), so a run that reaches it still finishes the organization in hand.
 */
export const RECONCILIATION_RUN_BUDGET_MS = 240_000;

/** Binds tenant work to an organization read from Storage's own tables. */
function inStorageOrganization<T>(organizationId: string, work: () => Promise<T>): Promise<T> {
  return runWithOrganizationContext(
    { organizationId, actor: { type: 'system', id: null }, role: null, scopes: [] },
    work,
  );
}

/**
 * Schedules the reconciliation of the byte entitlements with Billing every ten minutes in UTC
 * while `STORAGE_ENTITLEMENT_RECONCILIATION_ENABLED` is on, and removes the persisted schedule at
 * start-up while it is off, so a disabled deployment enqueues no more runs; the kit offers no
 * removal of runs already queued, which wait without a worker until their retention ends, or run
 * once, harmlessly, when the switch is on again. A run stops taking work at its deadline. An
 * organization passed over (Billing confirmed nothing, or applying failed) is logged by id only, at
 * `warn`; the run itself succeeds, so one organization never holds the others back. Billing refusing
 * Storage itself (`upstream.unauthorized`, `403 auth.issuer-not-allowed` or `auth.actor-not-allowed`)
 * stops the run and logs one `error` instead; an open circuit breaker stops it with one `warn`.
 */
export class ReconcileStorageEntitlementsHandler implements OnApplicationBootstrap {
  // #region Properties
  /** Reports counts and organization ids, never a limit, a plan or a Billing answer. */
  private readonly logger = new Logger(ReconcileStorageEntitlementsHandler.name);
  // #endregion

  // #region Constructor
  /** Binds the system job to the reconciliation command and its switch. */
  public constructor(
    private readonly workers: JobWorkerRegistry,
    private readonly scheduler: JobScheduler,
    private readonly reconcile: Pick<ReconcileStorageEntitlements, 'execute'>,
    private readonly queue: string,
    private readonly enabled: boolean,
    private readonly runBudgetMs: number = RECONCILIATION_RUN_BUDGET_MS,
  ) {}
  // #endregion

  // #region Methods
  /** Synchronizes the schedule with the switch and registers the worker when it is on. */
  public async onApplicationBootstrap(): Promise<void> {
    await this.synchronizeSchedule();
    if (this.enabled) await this.workers.work(this.queue, (job: Job) => this.handle(job));
  }

  /** Upserts the shared UTC schedule when on, removes it when off; both are idempotent. */
  public async synchronizeSchedule(): Promise<void> {
    if (this.enabled) {
      await this.scheduler.schedule(this.queue, '*/10 * * * *', {
        key: SCHEDULE_KEY,
        timeZone: 'UTC',
      });
    } else {
      await this.scheduler.unschedule(this.queue, { key: SCHEDULE_KEY });
    }
  }

  /** Runs only system jobs, within the run budget, and logs the organizations passed over by id. */
  public async handle(job: Job): Promise<void> {
    if (job.organizationId !== null) {
      throw new Error('Storage entitlement reconciliation requires a system job.');
    }
    const outcome = await this.reconcile.execute({
      signal: AbortSignal.any([job.signal, AbortSignal.timeout(this.runBudgetMs)]),
      inOrganization: inStorageOrganization,
    });
    // The organizations passed over before the run ended, whatever ended it.
    const passedOver =
      outcome.failedOrganizationIds.length > 0 || outcome.anomalousOrganizationIds.length > 0;
    if (passedOver) {
      this.logger.warn(outcome, 'Storage entitlement reconciliation passed organizations over');
    }
    if (outcome.unauthorized) {
      // One configuration defect for every organization, not a failure of one: the key of Storage
      // is missing from Billing's trusted issuers or differs, or its issuer or actor is not allowed.
      // Neither the token nor a body is kept.
      this.logger.error(
        { reason: 'storage-refused', service: 'billing-service', visited: outcome.visited },
        'Billing refused storage-service itself; the reconciliation stopped',
      );
    } else if (outcome.outage) {
      // Billing is down for every organization: the run stopped before the next one.
      this.logger.warn(
        { reason: 'circuit-open', service: 'billing-service', visited: outcome.visited },
        'Billing is unavailable; the reconciliation stopped and resumes on the next run',
      );
    } else if (!passedOver && (outcome.applied > 0 || outcome.interrupted)) {
      this.logger.log(outcome, 'Storage entitlements reconciled');
    }
  }
  // #endregion
}
