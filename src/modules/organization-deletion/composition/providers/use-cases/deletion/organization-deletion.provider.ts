import { CONFIG, InternalHttpClient, InternalTokenSigner } from '@cadenway/nest-common';
import { SystemTransactionRunner, TenantTransactionRunner } from '@cadenway/nest-common/database';
import type { FactoryProvider } from '@nestjs/common';

import type { AppConfig } from '../../../../../../config/app-config.js';
import type { OrganizationDataEraser } from '../../../../application/ports/outbound/storage/deletion/organization-data-eraser.port.js';
import type { OrganizationDataFence } from '../../../../application/ports/outbound/storage/deletion/organization-data-fence.port.js';
import type { OrganizationImportFence } from '../../../../application/ports/outbound/storage/deletion/organization-import-fence.port.js';
import { ApplyOrganizationDeletion } from '../../../../application/use-cases/commands/deletion/apply-organization-deletion/apply-organization-deletion.use-case.js';
import { EraseDeletedOrganizations } from '../../../../application/use-cases/commands/deletion/erase-deleted-organizations/erase-deleted-organizations.use-case.js';
import { RecordOrganizationDeletionTransition } from '../../../../application/use-cases/commands/deletion/record-organization-deletion-transition/record-organization-deletion-transition.use-case.js';
import { ReconcileImportSourceFences } from '../../../../application/use-cases/commands/deletion/reconcile-import-source-fences/reconcile-import-source-fences.use-case.js';
import { RecoverDeletedOrganizations } from '../../../../application/use-cases/commands/deletion/recover-deleted-organizations/recover-deleted-organizations.use-case.js';
import { HttpDeletedOrganizations } from '../../../../infrastructure/adapters/organization/http-deleted-organizations.adapter.js';
import { DrizzleDeletedOrganizationList } from '../../../../infrastructure/persistence/drizzle/repositories/deletion/drizzle-deleted-organization-list.repository.js';
import { DrizzleOrganizationErasureQueue } from '../../../../infrastructure/persistence/drizzle/repositories/deletion/drizzle-organization-erasure-queue.repository.js';
import { DrizzleRecoveryCursor } from '../../../../infrastructure/persistence/drizzle/repositories/deletion/drizzle-recovery-cursor.repository.js';
import { DrizzleOrganizationDeletionUnitOfWork } from '../../../../infrastructure/persistence/drizzle/transactions/deletion/drizzle-organization-deletion.unit-of-work.js';
import {
  ORGANIZATION_DATA_ERASER,
  ORGANIZATION_DATA_FENCE,
  ORGANIZATION_IMPORT_FENCE,
} from '../../../tokens/deletion/organization-deletion.token.js';

/** Binds the deletion operations to their tenant and system stores. */
export const organizationDeletionUseCaseProviders: readonly FactoryProvider[] = [
  {
    provide: RecordOrganizationDeletionTransition,
    inject: [TenantTransactionRunner],
    useFactory: (tenant: TenantTransactionRunner): RecordOrganizationDeletionTransition =>
      new RecordOrganizationDeletionTransition(new DrizzleOrganizationDeletionUnitOfWork(tenant)),
  },
  {
    provide: ApplyOrganizationDeletion,
    inject: [TenantTransactionRunner, ORGANIZATION_DATA_FENCE],
    useFactory: (
      tenant: TenantTransactionRunner,
      fences: OrganizationDataFence,
    ): ApplyOrganizationDeletion =>
      new ApplyOrganizationDeletion(new DrizzleOrganizationDeletionUnitOfWork(tenant), fences, {
        now: () => new Date(),
      }),
  },
  {
    provide: EraseDeletedOrganizations,
    inject: [SystemTransactionRunner, ORGANIZATION_DATA_ERASER],
    useFactory: (
      system: SystemTransactionRunner,
      data: OrganizationDataEraser,
    ): EraseDeletedOrganizations =>
      new EraseDeletedOrganizations(new DrizzleOrganizationErasureQueue(system), data, {
        now: () => new Date(),
      }),
  },
  {
    provide: ReconcileImportSourceFences,
    inject: [SystemTransactionRunner, ORGANIZATION_IMPORT_FENCE],
    useFactory: (
      system: SystemTransactionRunner,
      importFence: OrganizationImportFence,
    ): ReconcileImportSourceFences =>
      new ReconcileImportSourceFences(new DrizzleDeletedOrganizationList(system), importFence),
  },
  {
    // Built with the client of organization-service signed as `storage-service` whenever
    // `ORGANIZATION_SERVICE_URL` and `STORAGE_SERVICE_INTERNAL_TOKEN_PRIVATE_JWK` are configured,
    // `null` without them; the switch then requires both.
    provide: RecoverDeletedOrganizations,
    inject: [SystemTransactionRunner, ApplyOrganizationDeletion, CONFIG],
    useFactory: async (
      system: SystemTransactionRunner,
      apply: ApplyOrganizationDeletion,
      config: Readonly<AppConfig>,
    ): Promise<RecoverDeletedOrganizations | null> => {
      const baseUrl = config.ORGANIZATION_SERVICE_URL;
      const privateJwk = config.STORAGE_SERVICE_INTERNAL_TOKEN_PRIVATE_JWK;
      if (baseUrl === undefined || privateJwk === undefined) return null;
      const client = new InternalHttpClient({
        service: 'organization-service',
        baseUrl,
        signer: await InternalTokenSigner.create({ issuer: 'storage-service', privateJwk }),
        callTimeoutMs: 5_000,
      });
      return new RecoverDeletedOrganizations(
        new DrizzleRecoveryCursor(system),
        new HttpDeletedOrganizations(client),
        apply,
        { now: () => new Date() },
      );
    },
  },
];
