import type { FactoryProvider } from '@nestjs/common';

import { EraseOrganizationAttachments } from '../../../../../attachments/public/organization-erasure/erase-organization-attachments.js';
import { FenceOrganizationAttachments } from '../../../../../attachments/public/organization-erasure/fence-organization-attachments.js';
import { FenceOrganizationLogo } from '../../../../../profile-media/public/media/fence-organization-logo.js';
import { EraseOrganizationLogo } from '../../../../../profile-media/public/media/erase-organization-logo.js';
import type { OrganizationDataEraser } from '../../../../application/ports/outbound/storage/deletion/organization-data-eraser.port.js';
import type { OrganizationDataFence } from '../../../../application/ports/outbound/storage/deletion/organization-data-fence.port.js';
import {
  ORGANIZATION_DATA_ERASER,
  ORGANIZATION_DATA_FENCE,
} from '../../../tokens/deletion/organization-deletion.token.js';

/**
 * Fences the attachments and the logo of a deleted organization through the public operations of
 * Attachments and Profile Media, which join the caller's tenant transaction.
 */
export const organizationDataFenceProvider: FactoryProvider<OrganizationDataFence> = {
  provide: ORGANIZATION_DATA_FENCE,
  inject: [FenceOrganizationAttachments, FenceOrganizationLogo],
  useFactory: (
    attachments: FenceOrganizationAttachments,
    logos: FenceOrganizationLogo,
  ): OrganizationDataFence => ({
    async fence(organizationId) {
      await attachments.execute({ organizationId });
      await logos.execute({ organizationId });
    },
  }),
};

/** Erases each phase through the public operation of the module that owns its data. */
export const organizationDataEraserProvider: FactoryProvider<OrganizationDataEraser> = {
  provide: ORGANIZATION_DATA_ERASER,
  inject: [EraseOrganizationAttachments, EraseOrganizationLogo],
  useFactory: (
    attachments: EraseOrganizationAttachments,
    logos: EraseOrganizationLogo,
  ): OrganizationDataEraser => ({
    async erase(organizationId, phase, signal) {
      switch (phase) {
        case 'attachment-objects':
          return (await attachments.execute({ organizationId, phase: 'objects', signal })).done;
        case 'intake-objects':
          return (await attachments.execute({ organizationId, phase: 'intake-objects', signal }))
            .done;
        case 'logos':
          return (await logos.execute({ organizationId, signal })).done;
        case 'attachment-records':
          return (await attachments.execute({ organizationId, phase: 'records', signal })).done;
      }
    },
  }),
};
