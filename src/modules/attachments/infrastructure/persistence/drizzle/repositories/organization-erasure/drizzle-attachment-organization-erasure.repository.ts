import {
  FILE_DELETED_V1,
  FILE_UPLOADED_V1,
  INTAKE_ATTACHMENT_VERIFIED_V1,
} from '@cadenway/contracts/events/storage-service';
import type {
  SystemTransactionRunner,
  TenantTransactionRunner,
  TransactionScope,
} from '@cadenway/nest-common/database';
import { sql } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';

import type { IntakeAttachmentIdentity } from '../../../../../application/models/intake-attachment/intake-attachment-identity.model.js';
import type { IntakeErasureBatch } from '../../../../../application/models/organization-erasure/intake-erasure-batch.model.js';
import type { AttachmentOrganizationErasure } from '../../../../../application/ports/outbound/persistence/organization-erasure/attachment-organization-erasure.port.js';
import {
  fenceDeletedOrganization,
  isDeletedOrganization,
} from '../attachment/drizzle-attachment-organization-fence.repository.js';
import { attachmentCandidates } from '../../schemas/attachment/attachment-candidates.schema.js';
import { attachmentTaskTombstones } from '../../schemas/attachment/attachment-task-tombstones.schema.js';
import { attachmentUploadClaims } from '../../schemas/attachment/attachment-upload-claims.schema.js';
import { attachments } from '../../schemas/attachment/attachments.schema.js';
import { intakeAttachmentCandidates } from '../../schemas/attachment/intake-attachment-candidates.schema.js';
import { intakeAttachmentUploadClaims } from '../../schemas/attachment/intake-attachment-upload-claims.schema.js';
import { intakeAttachments } from '../../schemas/attachment/intake-attachments.schema.js';
import { storageByteEntitlements } from '../../schemas/attachment/storage-byte-entitlements.schema.js';
import { storageEntitlementReconciliationCursors } from '../../schemas/attachment/storage-entitlement-reconciliation-cursors.schema.js';

/** Facts the module appends to the outbox of the kit (`outbox_events`, Platform's migration). */
const ATTACHMENT_FACTS: readonly string[] = [
  FILE_UPLOADED_V1,
  FILE_DELETED_V1,
  INTAKE_ATTACHMENT_VERIFIED_V1,
];

/** Tables erased in order, the children of a foreign key before their parent. */
const ERASED_TABLES: readonly PgTable[] = [
  attachmentUploadClaims,
  attachmentCandidates,
  attachments,
  attachmentTaskTombstones,
  intakeAttachmentUploadClaims,
  intakeAttachmentCandidates,
  intakeAttachments,
  storageByteEntitlements,
];

/**
 * The rows of an organization deleted for good, through the tenant runner of the organization of
 * the context: each method opens its own tenant transaction, or joins the caller's. Every delete is
 * bounded by the leading `organization_id` of the primary keys.
 */
export class DrizzleAttachmentOrganizationErasure implements AttachmentOrganizationErasure {
  // #region Constructor
  /** Binds the tenant runner, and the system runner of the reconciliation state. */
  public constructor(
    private readonly tenant: TenantTransactionRunner,
    private readonly system: SystemTransactionRunner,
  ) {}
  // #endregion

  // #region Methods
  /** Records the permanent fence once. */
  public fence(organizationId: string): Promise<void> {
    return this.tenant.run((scope) => fenceDeletedOrganization(scope, organizationId));
  }

  /** Whether the organization is fenced. */
  public isFenced(organizationId: string): Promise<boolean> {
    return this.tenant.run((scope) => isDeletedOrganization(scope, organizationId), {
      readOnly: true,
    });
  }

  /** Reads a page of reservations and the opaque keys of their staging objects and candidates. */
  public listIntakeBatch(organizationId: string, limit: number): Promise<IntakeErasureBatch> {
    const id = organizationId.toLowerCase();
    return this.tenant.run(
      async (scope) => {
        this.requireTenant(scope, id);
        const reservations = await scope.db.execute<{
          publicationId: string;
          attachmentId: string;
          stagingObjectKey: string | null;
        }>(sql`
          select publication_id::text as "publicationId", id::text as "attachmentId",
            staging_object_key as "stagingObjectKey"
          from ${intakeAttachments}
          where organization_id = ${id}::uuid
          order by publication_id, id
          limit ${limit}`);
        const rows = reservations.rows;
        if (rows.length === 0) return { reservations: [] };
        const identities = rows.map((row) => ({
          organizationId: id,
          publicationId: row.publicationId,
          attachmentId: row.attachmentId,
        }));
        const candidates = await scope.db.execute<{
          publicationId: string;
          attachmentId: string;
          objectKey: string;
        }>(sql`
          select publication_id::text as "publicationId", attachment_id::text as "attachmentId",
            object_key as "objectKey"
          from ${intakeAttachmentCandidates}
          where organization_id = ${id}::uuid and object_key like 'intake/%'
            and (publication_id, attachment_id) in (${this.identityList(identities)})`);
        return {
          reservations: identities.map((attachment, index) => {
            const objectKeys = new Set<string>();
            const staging = rows[index]?.stagingObjectKey;
            if (staging?.startsWith('intake/') === true) objectKeys.add(staging);
            for (const candidate of candidates.rows) {
              if (
                candidate.publicationId === attachment.publicationId &&
                candidate.attachmentId === attachment.attachmentId
              ) {
                objectKeys.add(candidate.objectKey);
              }
            }
            return { attachment, objectKeys: [...objectKeys] };
          }),
        };
      },
      { readOnly: true },
    );
  }

  /** Deletes the reservations with their candidates and signing claims. */
  public async deleteIntakeAttachments(
    organizationId: string,
    reservations: readonly IntakeAttachmentIdentity[],
  ): Promise<void> {
    if (reservations.length === 0) return;
    const id = organizationId.toLowerCase();
    await this.tenant.run(async (scope) => {
      this.requireTenant(scope, id);
      const selected = this.identityList(reservations);
      await scope.db.execute(sql`
        delete from ${intakeAttachmentCandidates}
        where organization_id = ${id}::uuid and (publication_id, attachment_id) in (${selected})`);
      await scope.db.execute(sql`
        delete from ${intakeAttachmentUploadClaims}
        where organization_id = ${id}::uuid and (publication_id, attachment_id) in (${selected})`);
      await scope.db.execute(sql`
        delete from ${intakeAttachments}
        where organization_id = ${id}::uuid and (publication_id, id) in (${selected})`);
    });
  }

  /**
   * Deletes a bounded page of the attachment facts of the outbox the relay will never send again
   * (`sent`, then `failed`), then of the first table of the organization that still has rows. A
   * `pending` or `leased` fact stays for the relay. Each status is read on its own, so the `sent`
   * statement can use the kit's partial index of sent rows, which the relay purges after seven
   * days; the kit table takes no index of this service (Platform's MODULE.md).
   */
  public deleteRecords(organizationId: string, limit: number): Promise<number> {
    const id = organizationId.toLowerCase();
    return this.tenant.run(async (scope) => {
      this.requireTenant(scope, id);
      for (const status of ['sent', 'failed'] as const) {
        const relayed = await scope.db.execute(sql`
          delete from outbox_events where ctid = any(array(
            select ctid from outbox_events
            where status = ${status} and organization_id = ${id}::uuid
              and event_name in (${this.facts()})
            limit ${limit}
          ))`);
        if ((relayed.rowCount ?? 0) > 0) return relayed.rowCount ?? 0;
      }
      for (const table of ERASED_TABLES) {
        const result = await scope.db.execute(sql`
          delete from ${table} where ctid = any(array(
            select ctid from ${table} where organization_id = ${id}::uuid limit ${limit}
          ))`);
        const deleted = result.rowCount ?? 0;
        if (deleted > 0) return deleted;
      }
      return 0;
    });
  }

  /** Whether a `pending` or `leased` attachment fact of the organization still awaits the relay. */
  public hasUnsentFacts(organizationId: string): Promise<boolean> {
    const id = organizationId.toLowerCase();
    return this.tenant.run(
      async (scope) => {
        this.requireTenant(scope, id);
        const result = await scope.db.execute<{ waiting: boolean }>(sql`
          select exists (
            select from outbox_events
            where status in ('pending', 'leased') and organization_id = ${id}::uuid
              and event_name in (${this.facts()})
          ) as waiting`);
        return result.rows[0]?.waiting === true;
      },
      { readOnly: true },
    );
  }

  /** Removes the organization from the retries kept by the entitlement reconciliation. */
  public async forgetEntitlementRetry(organizationId: string): Promise<void> {
    const id = organizationId.toLowerCase();
    await this.system.run(async ({ db }) => {
      await db.execute(sql`
        update ${storageEntitlementReconciliationCursors}
        set retries = coalesce((
          select jsonb_agg(retry order by position)
          from jsonb_array_elements(retries) with ordinality as entry(retry, position)
          where lower(retry->>'organizationId') <> ${id}
        ), '[]'::jsonb)
        where exists (
          select from jsonb_array_elements(retries) as entry(retry)
          where lower(retry->>'organizationId') = ${id}
        )`);
    });
  }

  private facts() {
    return sql.join(
      ATTACHMENT_FACTS.map((name) => sql`${name}`),
      sql`, `,
    );
  }

  private identityList(reservations: readonly IntakeAttachmentIdentity[]) {
    return sql.join(
      reservations.map(
        ({ publicationId, attachmentId }) => sql`(${publicationId}::uuid, ${attachmentId}::uuid)`,
      ),
      sql`, `,
    );
  }

  private requireTenant(scope: TransactionScope, organizationId: string): void {
    if (scope.kind !== 'tenant' || scope.organizationId?.toLowerCase() !== organizationId) {
      throw new Error('The erasure of an organization requires its tenant scope.');
    }
  }
  // #endregion
}
