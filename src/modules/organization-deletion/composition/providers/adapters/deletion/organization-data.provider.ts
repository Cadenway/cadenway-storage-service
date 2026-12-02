import type { FactoryProvider } from '@nestjs/common';

import { EraseOrganizationAttachments } from '../../../../../attachments/public/organization-erasure/erase-organization-attachments.js';
import { FenceOrganizationAttachments } from '../../../../../attachments/public/organization-erasure/fence-organization-attachments.js';
import { EraseOrganizationImportSources } from '../../../../../import-sources/public/source/erase-organization-import-sources.js';
import { FenceOrganizationImportSources } from '../../../../../import-sources/public/source/fence-organization-import-sources.js';
import { FenceOrganizationLogo } from '../../../../../profile-media/public/media/fence-organization-logo.js';
import { EraseOrganizationLogo } from '../../../../../profile-media/public/media/erase-organization-logo.js';
import type { OrganizationDataEraser } from '../../../../application/ports/outbound/storage/deletion/organization-data-eraser.port.js';
import type { OrganizationDataFence } from '../../../../application/ports/outbound/storage/deletion/organization-data-fence.port.js';
import type { OrganizationImportFence } from '../../../../application/ports/outbound/storage/deletion/organization-import-fence.port.js';
import {
  ORGANIZATION_DATA_ERASER,
  ORGANIZATION_DATA_FENCE,
  ORGANIZATION_IMPORT_FENCE,
} from '../../../tokens/deletion/organization-deletion.token.js';

/**
 * Fences the attachments, the logo and the import sources of a deleted organization through the
 * public operations of Attachments, Profile Media and Import sources, which join the caller's tenant
 * transaction.
 */
export const organizationDataFenceProvider: FactoryProvider<OrganizationDataFence> = {
  provide: ORGANIZATION_DATA_FENCE,
  inject: [FenceOrganizationAttachments, FenceOrganizationLogo, FenceOrganizationImportSources],
  useFactory: (
    attachments: FenceOrganizationAttachments,
    logos: FenceOrganizationLogo,
    importSources: FenceOrganizationImportSources,
  ): OrganizationDataFence => ({
    async fence(organizationId) {
      await attachments.execute({ organizationId });
      await logos.execute({ organizationId });
      await importSources.execute({ organizationId });
    },
  }),
};

/**
 * Erases each phase through the public operation of the module that owns its data. The import
 * sources are erased in the `intake-objects` phase, after the opaque Intake objects: both are
 * transient uploads, and the phase list stays the one recorded in `organization_deletions`.
 */
export const organizationDataEraserProvider: FactoryProvider<OrganizationDataEraser> = {
  provide: ORGANIZATION_DATA_ERASER,
  inject: [EraseOrganizationAttachments, EraseOrganizationLogo, EraseOrganizationImportSources],
  useFactory: (
    attachments: EraseOrganizationAttachments,
    logos: EraseOrganizationLogo,
    importSources: EraseOrganizationImportSources,
  ): OrganizationDataEraser => ({
    async erase(organizationId, phase, signal) {
      switch (phase) {
        case 'attachment-objects':
          return (await attachments.execute({ organizationId, phase: 'objects', signal })).done;
        case 'intake-objects':
          if (
            !(await attachments.execute({ organizationId, phase: 'intake-objects', signal })).done
          ) {
            return false;
          }
          return (await importSources.execute({ organizationId, signal })).done;
        case 'logos':
          return (await logos.execute({ organizationId, signal })).done;
        case 'attachment-records':
          return (await attachments.execute({ organizationId, phase: 'records', signal })).done;
      }
    },
  }),
};

/** Confirms the import fence alone, for the start-up reconciliation of recorded deletions. */
export const organizationImportFenceProvider: FactoryProvider<OrganizationImportFence> = {
  provide: ORGANIZATION_IMPORT_FENCE,
  inject: [FenceOrganizationImportSources],
  useFactory: (importSources: FenceOrganizationImportSources): OrganizationImportFence => ({
    async fence(organizationId) {
      await importSources.execute({ organizationId });
    },
  }),
};
