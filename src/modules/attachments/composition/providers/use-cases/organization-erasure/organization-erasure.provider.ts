import { SystemTransactionRunner, TenantTransactionRunner } from '@cadenway/nest-common/database';
import type { FactoryProvider } from '@nestjs/common';

import type { AttachmentOrganizationObjectEraser } from '../../../../application/ports/outbound/object-storage/organization-erasure/attachment-organization-object-eraser.port.js';
import { EraseOrganizationAttachments } from '../../../../application/use-cases/commands/organization-erasure/erase-organization-attachments/erase-organization-attachments.use-case.js';
import { FenceOrganizationAttachments } from '../../../../application/use-cases/commands/organization-erasure/fence-organization-attachments/fence-organization-attachments.use-case.js';
import { DrizzleAttachmentOrganizationErasure } from '../../../../infrastructure/persistence/drizzle/repositories/organization-erasure/drizzle-attachment-organization-erasure.repository.js';
import { ATTACHMENT_OBJECT_STORE } from '../../../tokens/attachment/attachment-object-store.token.js';

/** Binds the fence and the erasure of a deleted organization, exported to Organization deletion. */
export const organizationErasureProviders: readonly FactoryProvider[] = [
  {
    provide: FenceOrganizationAttachments,
    inject: [TenantTransactionRunner, SystemTransactionRunner],
    useFactory: (
      tenant: TenantTransactionRunner,
      system: SystemTransactionRunner,
    ): FenceOrganizationAttachments =>
      new FenceOrganizationAttachments(new DrizzleAttachmentOrganizationErasure(tenant, system)),
  },
  {
    provide: EraseOrganizationAttachments,
    inject: [TenantTransactionRunner, SystemTransactionRunner, ATTACHMENT_OBJECT_STORE],
    useFactory: (
      tenant: TenantTransactionRunner,
      system: SystemTransactionRunner,
      objects: AttachmentOrganizationObjectEraser,
    ): EraseOrganizationAttachments =>
      new EraseOrganizationAttachments(
        new DrizzleAttachmentOrganizationErasure(tenant, system),
        objects,
      ),
  },
];
