import { CONFIG } from '@cadenway/nest-common';
import { SystemTransactionRunner, TenantTransactionRunner } from '@cadenway/nest-common/database';
import { JobScheduler, JobWorkerRegistry } from '@cadenway/nest-jobs/runtime';
import type { FactoryProvider, Provider } from '@nestjs/common';

import type { AppConfig } from '../../../../../../config/app-config.js';
import { CLEAN_IMPORT_SOURCES_QUEUE } from '../../../../../../config/job-queues.js';
import type { ImportSourceObjects } from '../../../../application/ports/outbound/object-storage/source/import-source-objects.port.js';
import type { ImportSourceUnitOfWork } from '../../../../application/ports/outbound/transactions/source/import-source-unit-of-work.port.js';
import { CleanImportSources } from '../../../../application/use-cases/commands/source/clean-import-sources/clean-import-sources.use-case.js';
import { EraseOrganizationImportSources } from '../../../../application/use-cases/commands/source/erase-organization-import-sources/erase-organization-import-sources.use-case.js';
import { FenceOrganizationImportSources } from '../../../../application/use-cases/commands/source/fence-organization-import-sources/fence-organization-import-sources.use-case.js';
import { EraseFencedOrganizations } from '../../../../application/use-cases/commands/source/erase-fenced-organizations/erase-fenced-organizations.use-case.js';
import { DeleteImportSource } from '../../../../application/use-cases/commands/source/delete-import-source/delete-import-source.use-case.js';
import { SignImportSourceTransfer } from '../../../../application/use-cases/commands/source/sign-import-source-transfer/sign-import-source-transfer.use-case.js';
import { ReadImportSource } from '../../../../application/use-cases/queries/source/read-import-source/read-import-source.use-case.js';
import { AesImportSourceReceiptCipher } from '../../../../infrastructure/adapters/crypto/aes-import-source-receipt-cipher.adapter.js';
import { SystemImportSourceClock } from '../../../../infrastructure/adapters/runtime/system-import-source-clock.adapter.js';
import { DrizzleImportSourceFenceQueue } from '../../../../infrastructure/persistence/drizzle/repositories/source/drizzle-import-source-fence-queue.repository.js';
import { DrizzleImportSourceCleanup } from '../../../../infrastructure/persistence/drizzle/repositories/source/drizzle-import-source-cleanup.repository.js';
import { DrizzleImportSourceUnitOfWork } from '../../../../infrastructure/persistence/drizzle/transactions/source/drizzle-import-source.unit-of-work.js';
import { CleanImportSourcesHandler } from '../../../../presentation/jobs/handlers/source/clean-import-sources.handler.js';
import { IMPORT_SOURCE_OBJECTS } from '../../../tokens/source/import-sources.token.js';

/** Injection token of the tenant unit of work. */
const IMPORT_SOURCE_UNIT_OF_WORK = Symbol('IMPORT_SOURCE_UNIT_OF_WORK');

const clock = new SystemImportSourceClock();

/** Composes the operations of the import sources with their adapters. */
export const importSourceProviders: readonly Provider[] = [
  {
    provide: IMPORT_SOURCE_UNIT_OF_WORK,
    inject: [TenantTransactionRunner, CONFIG],
    useFactory: (
      tenant: TenantTransactionRunner,
      { objectStorage }: Readonly<AppConfig>,
    ): ImportSourceUnitOfWork =>
      new DrizzleImportSourceUnitOfWork(
        tenant,
        objectStorage === undefined
          ? null
          : new AesImportSourceReceiptCipher(objectStorage.receiptKeys),
      ),
  },
  {
    provide: SignImportSourceTransfer,
    inject: [IMPORT_SOURCE_UNIT_OF_WORK, IMPORT_SOURCE_OBJECTS],
    useFactory: (work: ImportSourceUnitOfWork, objects: ImportSourceObjects) =>
      new SignImportSourceTransfer(work, objects, clock),
  },
  {
    provide: ReadImportSource,
    inject: [IMPORT_SOURCE_UNIT_OF_WORK, IMPORT_SOURCE_OBJECTS],
    useFactory: (work: ImportSourceUnitOfWork, objects: ImportSourceObjects) =>
      new ReadImportSource(work, objects, clock),
  },
  {
    provide: DeleteImportSource,
    inject: [IMPORT_SOURCE_UNIT_OF_WORK, IMPORT_SOURCE_OBJECTS],
    useFactory: (work: ImportSourceUnitOfWork, objects: ImportSourceObjects) =>
      new DeleteImportSource(work, objects, clock),
  },
  {
    provide: FenceOrganizationImportSources,
    inject: [IMPORT_SOURCE_UNIT_OF_WORK],
    useFactory: (work: ImportSourceUnitOfWork) => new FenceOrganizationImportSources(work, clock),
  },
  {
    provide: EraseOrganizationImportSources,
    inject: [IMPORT_SOURCE_UNIT_OF_WORK, IMPORT_SOURCE_OBJECTS],
    useFactory: (work: ImportSourceUnitOfWork, objects: ImportSourceObjects) =>
      new EraseOrganizationImportSources(work, objects),
  },
];

/** Schedules the cleanup whenever object storage is configured. */
export const cleanImportSourcesHandlerProvider: FactoryProvider<CleanImportSourcesHandler> = {
  provide: CleanImportSourcesHandler,
  inject: [
    JobWorkerRegistry,
    JobScheduler,
    SystemTransactionRunner,
    IMPORT_SOURCE_OBJECTS,
    EraseOrganizationImportSources,
    CONFIG,
  ],
  useFactory: (
    workers: JobWorkerRegistry,
    scheduler: JobScheduler,
    system: SystemTransactionRunner,
    objects: ImportSourceObjects,
    eraseOrganization: EraseOrganizationImportSources,
    { objectStorage }: Readonly<AppConfig>,
  ): CleanImportSourcesHandler =>
    new CleanImportSourcesHandler(
      workers,
      scheduler,
      new CleanImportSources(new DrizzleImportSourceCleanup(system), objects),
      new EraseFencedOrganizations(new DrizzleImportSourceFenceQueue(system), eraseOrganization),
      CLEAN_IMPORT_SOURCES_QUEUE,
      objectStorage !== undefined,
    ),
};
