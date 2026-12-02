import { CONFIG } from '@cadenway/nest-common';
import { EventConsumers } from '@cadenway/nest-messaging';
import { JobScheduler, JobWorkerRegistry } from '@cadenway/nest-jobs/runtime';
import type { FactoryProvider } from '@nestjs/common';

import type { AppConfig } from '../../../../../../config/app-config.js';
import { ApplyOrganizationDeletion } from '../../../../application/use-cases/commands/deletion/apply-organization-deletion/apply-organization-deletion.use-case.js';
import { EraseDeletedOrganizations } from '../../../../application/use-cases/commands/deletion/erase-deleted-organizations/erase-deleted-organizations.use-case.js';
import { RecordOrganizationDeletionTransition } from '../../../../application/use-cases/commands/deletion/record-organization-deletion-transition/record-organization-deletion-transition.use-case.js';
import { RecoverDeletedOrganizations } from '../../../../application/use-cases/commands/deletion/recover-deleted-organizations/recover-deleted-organizations.use-case.js';
import { EraseDeletedOrganizationsHandler } from '../../../../presentation/jobs/handlers/deletion/erase-deleted-organizations.handler.js';
import { ReconcileImportSourceFences } from '../../../../application/use-cases/commands/deletion/reconcile-import-source-fences/reconcile-import-source-fences.use-case.js';
import { ReconcileImportSourceFencesHandler } from '../../../../presentation/jobs/handlers/deletion/reconcile-import-source-fences.handler.js';
import { RecoverDeletedOrganizationsHandler } from '../../../../presentation/jobs/handlers/deletion/recover-deleted-organizations.handler.js';
import { OrganizationDeletionEventsHandler } from '../../../../presentation/messaging/handlers/organization/organization-deletion-events.handler.js';

/** Subscribes the deletion events while `STORAGE_ORGANIZATION_DELETION_ENABLED` is on. */
export const organizationDeletionEventsProvider: FactoryProvider<OrganizationDeletionEventsHandler> =
  {
    provide: OrganizationDeletionEventsHandler,
    inject: [
      EventConsumers,
      RecordOrganizationDeletionTransition,
      ApplyOrganizationDeletion,
      CONFIG,
    ],
    useFactory: (
      events: EventConsumers,
      record: RecordOrganizationDeletionTransition,
      apply: ApplyOrganizationDeletion,
      { STORAGE_ORGANIZATION_DELETION_ENABLED }: Readonly<AppConfig>,
    ): OrganizationDeletionEventsHandler =>
      new OrganizationDeletionEventsHandler(
        events,
        record,
        apply,
        STORAGE_ORGANIZATION_DELETION_ENABLED,
      ),
  };

/** Schedules the erasure on its system queue while the switch is on, and removes it while off. */
export function eraseDeletedOrganizationsHandlerProvider(
  queue: string,
): FactoryProvider<EraseDeletedOrganizationsHandler> {
  return {
    provide: EraseDeletedOrganizationsHandler,
    inject: [JobWorkerRegistry, JobScheduler, EraseDeletedOrganizations, CONFIG],
    useFactory: (
      workers: JobWorkerRegistry,
      scheduler: JobScheduler,
      erase: EraseDeletedOrganizations,
      { STORAGE_ORGANIZATION_DELETION_ENABLED }: Readonly<AppConfig>,
    ): EraseDeletedOrganizationsHandler =>
      new EraseDeletedOrganizationsHandler(
        workers,
        scheduler,
        erase,
        queue,
        STORAGE_ORGANIZATION_DELETION_ENABLED,
      ),
  };
}

/** Schedules the recovery on its system queue while the switch is on, and removes it while off. */
export function recoverDeletedOrganizationsHandlerProvider(
  queue: string,
): FactoryProvider<RecoverDeletedOrganizationsHandler> {
  return {
    provide: RecoverDeletedOrganizationsHandler,
    inject: [JobWorkerRegistry, JobScheduler, RecoverDeletedOrganizations, CONFIG],
    useFactory: (
      workers: JobWorkerRegistry,
      scheduler: JobScheduler,
      recover: RecoverDeletedOrganizations | null,
      { STORAGE_ORGANIZATION_DELETION_ENABLED }: Readonly<AppConfig>,
    ): RecoverDeletedOrganizationsHandler =>
      new RecoverDeletedOrganizationsHandler(
        workers,
        scheduler,
        recover ?? {
          execute: () => Promise.reject(new Error('The recovery of deleted organizations is off.')),
        },
        queue,
        STORAGE_ORGANIZATION_DELETION_ENABLED && recover !== null,
      ),
  };
}

/** Confirms at start-up the import fence of every organization recorded as deleted. */
export const reconcileImportSourceFencesHandlerProvider: FactoryProvider<ReconcileImportSourceFencesHandler> =
  {
    provide: ReconcileImportSourceFencesHandler,
    inject: [ReconcileImportSourceFences],
    useFactory: (reconcile: ReconcileImportSourceFences): ReconcileImportSourceFencesHandler =>
      new ReconcileImportSourceFencesHandler(reconcile),
  };
