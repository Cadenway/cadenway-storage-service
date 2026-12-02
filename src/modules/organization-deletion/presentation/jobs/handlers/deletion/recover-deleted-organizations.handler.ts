import { runWithOrganizationContext } from '@cadenway/nest-common';
import type { Job, JobScheduler, JobWorkerRegistry } from '@cadenway/nest-jobs/runtime';
import { Logger, type OnApplicationBootstrap } from '@nestjs/common';

import type { RecoverDeletedOrganizations } from '../../../../application/use-cases/commands/deletion/recover-deleted-organizations/recover-deleted-organizations.use-case.js';

/** Key of the persisted schedule. */
const SCHEDULE_KEY = 'ten-minutes';

/** Budget of one run, inside the 300 s expiry of its queue. */
const RUN_BUDGET_MS = 240_000;

/** Applies a tombstone in the context of its organization, as its event would be. */
function inDeletedOrganization<T>(organizationId: string, work: () => Promise<T>): Promise<T> {
  return runWithOrganizationContext(
    { organizationId, actor: { type: 'system', id: null }, role: null, scopes: [] },
    work,
  );
}

/**
 * Recovers missed deletions from organization-service every ten minutes in UTC while
 * `STORAGE_ORGANIZATION_DELETION_ENABLED` is on, the first time within ten minutes of the start,
 * and removes the persisted schedule at start-up while it is off. A run that fails (an export
 * outage, Storage refused) keeps its cursor and is retried by pg-boss, then by the next schedule.
 */
export class RecoverDeletedOrganizationsHandler implements OnApplicationBootstrap {
  // #region Properties
  /** Reports counts only. */
  private readonly logger = new Logger(RecoverDeletedOrganizationsHandler.name);
  // #endregion

  // #region Constructor
  /** Binds the system job to the recovery and its switch. */
  public constructor(
    private readonly workers: JobWorkerRegistry,
    private readonly scheduler: JobScheduler,
    private readonly recover: Pick<RecoverDeletedOrganizations, 'execute'>,
    private readonly queue: string,
    private readonly enabled: boolean,
  ) {}
  // #endregion

  // #region Methods
  /** Synchronizes the schedule with the switch and registers the worker when it is on. */
  public async onApplicationBootstrap(): Promise<void> {
    if (!this.enabled) {
      await this.scheduler.unschedule(this.queue, { key: SCHEDULE_KEY });
      return;
    }
    await this.scheduler.schedule(this.queue, '*/10 * * * *', {
      key: SCHEDULE_KEY,
      timeZone: 'UTC',
    });
    await this.workers.work(this.queue, (job: Job) => this.handle(job));
  }

  /** Runs only system jobs, within the run budget. */
  public async handle(job: Job): Promise<void> {
    if (job.organizationId !== null) {
      throw new Error('The recovery of deleted organizations requires a system job.');
    }
    const outcome = await this.recover.execute({
      signal: AbortSignal.any([job.signal, AbortSignal.timeout(RUN_BUDGET_MS)]),
      inOrganization: inDeletedOrganization,
    });
    if (outcome.failed > 0) {
      this.logger.warn(outcome, 'Some missed deletions of organizations wait for a retry');
    } else if (outcome.recovered > 0) {
      this.logger.log(outcome, 'Recovered missed deletions of organizations');
    }
  }
  // #endregion
}
