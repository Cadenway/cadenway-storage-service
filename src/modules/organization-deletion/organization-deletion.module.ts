import { Module } from '@nestjs/common';

import {
  ERASE_DELETED_ORGANIZATIONS_QUEUE,
  RECOVER_DELETED_ORGANIZATIONS_QUEUE,
} from '../../config/job-queues.js';
import { AttachmentsModule } from '../attachments/attachments.module.js';
import { ImportSourcesModule } from '../import-sources/import-sources.module.js';
import { ProfileMediaModule } from '../profile-media/profile-media.module.js';
import {
  eraseDeletedOrganizationsHandlerProvider,
  organizationDeletionEventsProvider,
  reconcileImportSourceFencesHandlerProvider,
  recoverDeletedOrganizationsHandlerProvider,
} from './composition/providers/adapters/deletion/organization-deletion-handlers.provider.js';
import {
  organizationDataEraserProvider,
  organizationDataFenceProvider,
  organizationImportFenceProvider,
} from './composition/providers/adapters/deletion/organization-data.provider.js';
import { organizationDeletionUseCaseProviders } from './composition/providers/use-cases/deletion/organization-deletion.provider.js';

/**
 * Composition boundary of the deletion of organizations: the deletion state and tombstones, the
 * leased erasure of the deleted organizations through Attachments, Profile Media and Import sources,
 * and the recovery of missed deletions.
 */
@Module({
  imports: [AttachmentsModule, ProfileMediaModule, ImportSourcesModule],
  providers: [
    organizationDataFenceProvider,
    organizationDataEraserProvider,
    organizationImportFenceProvider,
    ...organizationDeletionUseCaseProviders,
    organizationDeletionEventsProvider,
    eraseDeletedOrganizationsHandlerProvider(ERASE_DELETED_ORGANIZATIONS_QUEUE),
    recoverDeletedOrganizationsHandlerProvider(RECOVER_DELETED_ORGANIZATIONS_QUEUE),
    reconcileImportSourceFencesHandlerProvider,
  ],
})
export class OrganizationDeletionModule {}
