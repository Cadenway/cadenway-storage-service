import { runWithOrganizationContext } from '@cadenway/nest-common';
import type { Job, JobScheduler, JobWorkerRegistry } from '@cadenway/nest-jobs/runtime';
import { Logger, type OnApplicationBootstrap } from '@nestjs/common';

import type { CleanImportSources } from '../../../../application/use-cases/commands/source/clean-import-sources/clean-import-sources.use-case.js';
import type { EraseFencedOrganizations } from '../../../../application/use-cases/commands/source/erase-fenced-organizations/erase-fenced-organizations.use-case.js';

/** Key of the persisted schedule. */
const SCHEDULE_KEY = 'minutely';

/** Budget of one run, well inside the 900 s expiry of its queue. */
const RUN_BUDGET_MS = 600_000;

/** Binds tenant work to an organization read from Storage's own database. */
function inFencedOrganization<T>(organizationId: string, work: () => Promise<T>): Promise<T> {
  return runWithOrganizationContext(
    { organizationId, actor: { type: 'system', id: null }, role: null, scopes: [] },
    work,
  );
}

/**
 * Erases due import sources, then the import objects of organizations deleted for good, every
 * minute in UTC whenever object storage is configured, whatever `STORAGE_IMPORTS_ENABLED` says, so
 * that files uploaded before the switch went off are still erased on time. Without object storage
 * the persisted schedule is removed.
 */
export class CleanImportSourcesHandler implements OnApplicationBootstrap {
  // #region Properties
  /** Reports counts only, never an organization, an upload id or a key. */
  private readonly logger = new Logger(CleanImportSourcesHandler.name);
  // #endregion

  // #region Constructor
  /** Binds the system job to both cleanups. */
  public constructor(
    private readonly workers: JobWorkerRegistry,
    private readonly scheduler: JobScheduler,
    private readonly clean: Pick<CleanImportSources, 'execute'>,
    private readonly eraseFenced: Pick<EraseFencedOrganizations, 'execute'>,
    private readonly queue: string,
    private readonly enabled: boolean,
  ) {}
  // #endregion

  // #region Methods
  /** Synchronizes the schedule and registers the worker when object storage is configured. */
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
      throw new Error('The cleanup of import sources requires a system job.');
    }
    const signal = AbortSignal.any([job.signal, AbortSignal.timeout(RUN_BUDGET_MS)]);
    const sources = await this.clean.execute({ signal });
    const organizations = await this.eraseFenced.execute({
      signal,
      inOrganization: inFencedOrganization,
    });
    const counts = {
      erased: sources.erased,
      failures: sources.failures,
      organizationsErased: organizations.erased,
      organizationFailures: organizations.failures,
    };
    if (counts.failures > 0 || counts.organizationFailures > 0) {
      this.logger.warn(counts, 'Cleanup of import sources incomplete');
    } else if (counts.erased > 0 || counts.organizationsErased > 0) {
      this.logger.log(counts, 'Import sources erased');
    }
  }
  // #endregion
}
