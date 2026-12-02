import { runWithOrganizationContext } from '@cadenway/nest-common';
import type { Job, JobScheduler, JobWorkerRegistry } from '@cadenway/nest-jobs/runtime';
import { Logger, type OnApplicationBootstrap } from '@nestjs/common';

import type { EraseDeletedOrganizations } from '../../../../application/use-cases/commands/deletion/erase-deleted-organizations/erase-deleted-organizations.use-case.js';

/** Key of the persisted schedule. */
const SCHEDULE_KEY = 'minutely';

/** Budget of one run, well inside the 900 s expiry of its queue. */
const RUN_BUDGET_MS = 600_000;

/** Binds tenant work to the organization of a row read from Storage's own database. */
function inDeletedOrganization<T>(organizationId: string, work: () => Promise<T>): Promise<T> {
  return runWithOrganizationContext(
    { organizationId, actor: { type: 'system', id: null }, role: null, scopes: [] },
    work,
  );
}

/**
 * Runs the erasure of the deleted organizations every minute in UTC while
 * `STORAGE_ORGANIZATION_DELETION_ENABLED` is on, and removes the persisted schedule at start-up
 * while it is off. A failed organization is logged by count only and resumes after its backoff;
 * the run itself succeeds, so one organization never holds the others back.
 */
export class EraseDeletedOrganizationsHandler implements OnApplicationBootstrap {
  // #region Properties
  /** Reports counts only, never an organization, a key or a provider answer. */
  private readonly logger = new Logger(EraseDeletedOrganizationsHandler.name);
  // #endregion

  // #region Constructor
  /** Binds the system job to the erasure and its switch. */
  public constructor(
    private readonly workers: JobWorkerRegistry,
    private readonly scheduler: JobScheduler,
    private readonly erase: Pick<EraseDeletedOrganizations, 'execute'>,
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
    await this.scheduler.schedule(this.queue, '* * * * *', { key: SCHEDULE_KEY, timeZone: 'UTC' });
    await this.workers.work(this.queue, (job: Job) => this.handle(job));
  }

  /** Runs only system jobs, within the run budget. */
  public async handle(job: Job): Promise<void> {
    if (job.organizationId !== null) {
      throw new Error('The erasure of deleted organizations requires a system job.');
    }
    const counts = await this.erase.execute({
      signal: AbortSignal.any([job.signal, AbortSignal.timeout(RUN_BUDGET_MS)]),
      inOrganization: inDeletedOrganization,
    });
    if (counts.failures > 0) {
      this.logger.warn(counts, 'Erasure of deleted organizations incomplete');
    } else if (counts.steps > 0) {
      this.logger.log(counts, 'Erasure of deleted organizations advanced');
    }
  }
  // #endregion
}
