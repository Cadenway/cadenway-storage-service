import {
  eventSchemas,
  ORGANIZATION_DELETED_V1,
  ORGANIZATION_DELETION_CANCELLED_V1,
  ORGANIZATION_DELETION_SCHEDULED_V1,
} from '@cadenway/contracts/events/organization-service';
import { requireOrganizationId } from '@cadenway/nest-common';
import type { EventConsumers, EventContext } from '@cadenway/nest-messaging';
import type { OnApplicationBootstrap } from '@nestjs/common';

import type { ApplyOrganizationDeletion } from '../../../../application/use-cases/commands/deletion/apply-organization-deletion/apply-organization-deletion.use-case.js';
import type { RecordOrganizationDeletionTransition } from '../../../../application/use-cases/commands/deletion/record-organization-deletion-transition/record-organization-deletion-transition.use-case.js';

/** Requires the delivery tenant to be the organization the fact names. */
function deliveryTenant(organizationId: string, { signal }: EventContext): string {
  signal.throwIfAborted();
  const tenant = requireOrganizationId().toLowerCase();
  if (tenant !== organizationId.toLowerCase()) {
    throw new Error('A deletion event requires the tenant of its organization.');
  }
  return tenant;
}

/**
 * Consumes the three deletion events of organization-service in the kit's delivery transaction,
 * deduplicated on the event id, through the durables
 * `storage-service__record-organization-deletion-scheduled`,
 * `storage-service__record-organization-deletion-cancelled` and
 * `storage-service__erase-deleted-organization`, each replaying the retained history. A scheduling
 * or a cancellation is recorded by `deletionSequence`; the final deletion, from the system actor of
 * organization-service only, records the tombstone and fences the organization's data, and every
 * later event of the organization changes nothing. Subscribed only while
 * `STORAGE_ORGANIZATION_DELETION_ENABLED` is on.
 */
export class OrganizationDeletionEventsHandler implements OnApplicationBootstrap {
  // #region Constructor
  /** Binds the durable consumer, the two operations and the switch. */
  public constructor(
    private readonly events: Pick<EventConsumers, 'subscribe'>,
    private readonly record: Pick<RecordOrganizationDeletionTransition, 'execute'>,
    private readonly apply: Pick<ApplyOrganizationDeletion, 'execute'>,
    private readonly enabled: boolean,
  ) {}
  // #endregion

  // #region Methods
  /** Subscribes the three durables when the switch is on. */
  public async onApplicationBootstrap(): Promise<void> {
    if (!this.enabled) return;
    await this.events.subscribe({
      handler: 'record-organization-deletion-scheduled',
      schemas: eventSchemas,
      event: ORGANIZATION_DELETION_SCHEDULED_V1,
      deliverPolicy: 'all',
      handle: async (fact, context) => {
        const organizationId = deliveryTenant(fact.organizationId, context);
        await this.record.execute({
          organizationId,
          status: 'scheduled',
          deletionSequence: fact.deletionSequence,
        });
        context.signal.throwIfAborted();
      },
    });
    await this.events.subscribe({
      handler: 'record-organization-deletion-cancelled',
      schemas: eventSchemas,
      event: ORGANIZATION_DELETION_CANCELLED_V1,
      deliverPolicy: 'all',
      handle: async (fact, context) => {
        const organizationId = deliveryTenant(fact.organizationId, context);
        await this.record.execute({
          organizationId,
          status: 'cancelled',
          deletionSequence: fact.deletionSequence,
        });
        context.signal.throwIfAborted();
      },
    });
    await this.events.subscribe({
      handler: 'erase-deleted-organization',
      schemas: eventSchemas,
      event: ORGANIZATION_DELETED_V1,
      deliverPolicy: 'all',
      handle: async (fact, context) => {
        const organizationId = deliveryTenant(fact.organizationId, context);
        if (fact.actor.type !== 'system' || fact.actor.id !== 'organization-service') {
          throw new Error('A final deletion requires the Organization system actor.');
        }
        await this.apply.execute({
          organizationId,
          deletionSequence: fact.deletionSequence,
          deletedAt: new Date(fact.occurredAt),
        });
        context.signal.throwIfAborted();
      },
    });
  }
  // #endregion
}
