import {
  ORGANIZATION_DELETED_V1,
  ORGANIZATION_DELETION_CANCELLED_V1,
  ORGANIZATION_DELETION_SCHEDULED_V1,
} from '@cadenway/contracts/events/organization-service';
import type {
  OrganizationDeletedV1,
  OrganizationDeletionCancelledV1,
  OrganizationDeletionScheduledV1,
} from '@cadenway/contracts/events/organization-service';
import { runWithOrganizationContext } from '@cadenway/nest-common';
import type { EventConsumers, EventContext } from '@cadenway/nest-messaging';
import { describe, expect, it, vi } from 'vitest';

import { OrganizationDeletionEventsHandler } from './organization-deletion-events.handler.js';

const atelierNord = '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b2f';
const camille = '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b30';
const scheduled: OrganizationDeletionScheduledV1 = {
  id: '019a7a10-2b3c-7d4e-8f5a-6b7c8d9e0f21',
  occurredAt: '2026-12-02T10:00:00Z',
  organizationId: atelierNord,
  actor: { type: 'user', id: camille },
  version: 5,
  deletionId: '019a7a10-2b3c-7d4e-8f5a-6b7c8d9e0f11',
  deletionSequence: 1,
  deleteAt: '2027-01-01T10:00:00Z',
  organization: { name: 'Atelier Nord' },
};
const cancelled: OrganizationDeletionCancelledV1 = {
  id: '019a7a10-2b3c-7d4e-8f5a-6b7c8d9e0f22',
  occurredAt: '2026-12-05T08:30:00Z',
  organizationId: atelierNord,
  actor: { type: 'user', id: camille },
  version: 6,
  deletionId: scheduled.deletionId,
  deletionSequence: 2,
};
const deleted: OrganizationDeletedV1 = {
  id: '019b7a10-2b3c-7d4e-8f5a-6b7c8d9e0f23',
  occurredAt: '2027-01-01T10:00:05Z',
  organizationId: atelierNord,
  actor: { type: 'system', id: 'organization-service' },
  version: 6,
  deletionId: scheduled.deletionId,
  deletionSequence: 2,
  ownerUserId: camille,
  organization: { name: 'Atelier Nord' },
};

async function fixture(enabled = true) {
  const subscribe = vi.fn<EventConsumers['subscribe']>().mockResolvedValue(undefined);
  const record = vi.fn().mockResolvedValue({ applied: true });
  const apply = vi.fn().mockResolvedValue({ applied: true });
  await new OrganizationDeletionEventsHandler(
    { subscribe },
    { execute: record },
    { execute: apply },
    enabled,
  ).onApplicationBootstrap();
  const context: EventContext = {
    signal: new AbortController().signal,
    streamSequence: 1,
    deliveryCount: 1,
    redelivered: false,
    claimVersion: vi.fn<EventContext['claimVersion']>(),
  };
  const deliver = (event: string, fact: unknown, tenant = atelierNord): Promise<void> => {
    const subscription = subscribe.mock.calls.find(([options]) => options.event === event)?.[0];
    if (subscription === undefined) throw new Error(`No subscription to ${event}.`);
    const handle = subscription.handle as (
      payload: unknown,
      context: EventContext,
    ) => Promise<void>;
    return runWithOrganizationContext(
      { organizationId: tenant, actor: { type: 'system', id: null }, role: null, scopes: [] },
      () => handle(fact, context),
    );
  };
  return { subscribe, record, apply, deliver };
}

describe('OrganizationDeletionEventsHandler', () => {
  it('subscribes the three durables replaying the whole history', async () => {
    const { subscribe } = await fixture();

    expect(
      subscribe.mock.calls.map(([options]) => [options.handler, options.deliverPolicy]),
    ).toEqual([
      ['record-organization-deletion-scheduled', 'all'],
      ['record-organization-deletion-cancelled', 'all'],
      ['erase-deleted-organization', 'all'],
    ]);
  });

  it('subscribes nothing while the switch is off', async () => {
    const { subscribe } = await fixture(false);

    expect(subscribe).not.toHaveBeenCalled();
  });

  it('records the scheduling and the cancellation by their sequence', async () => {
    const { record, deliver } = await fixture();

    await deliver(ORGANIZATION_DELETION_CANCELLED_V1, cancelled);
    await deliver(ORGANIZATION_DELETION_SCHEDULED_V1, scheduled);

    expect(record.mock.calls).toEqual([
      [{ organizationId: atelierNord, status: 'cancelled', deletionSequence: 2 }],
      [{ organizationId: atelierNord, status: 'scheduled', deletionSequence: 1 }],
    ]);
  });

  it('applies the final deletion from the Organization system actor only', async () => {
    const { apply, deliver } = await fixture();

    await deliver(ORGANIZATION_DELETED_V1, deleted);
    await expect(
      deliver(ORGANIZATION_DELETED_V1, { ...deleted, actor: { type: 'user', id: camille } }),
    ).rejects.toThrow('Organization system actor');

    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith({
      organizationId: atelierNord,
      deletionSequence: 2,
      deletedAt: new Date('2027-01-01T10:00:05Z'),
    });
  });

  it('refuses a deletion event delivered in another tenant', async () => {
    const { apply, deliver } = await fixture();

    await expect(
      deliver(ORGANIZATION_DELETED_V1, deleted, '01938f6e-0000-7000-8000-000000000002'),
    ).rejects.toThrow('tenant');
    expect(apply).not.toHaveBeenCalled();
  });
});
