import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { SubscriptionChangedV1 } from '@cadenway/contracts/events/billing-service';
import {
  createApplication,
  InternalTokenSigner,
  loadConfig,
  runWithOrganizationContext,
} from '@cadenway/nest-common';
import type {
  Ed25519PrivateJwk,
  Ed25519PublicJwk,
  OrganizationContext,
} from '@cadenway/nest-common';
import { SystemTransactionRunner, TenantTransactionRunner } from '@cadenway/nest-common/database';
import { JobScheduler, JobWorkerRegistry } from '@cadenway/nest-jobs/runtime';
import { Controller, Get, Injectable, Module } from '@nestjs/common';
import type { BeforeApplicationShutdown } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { AppModule } from '../src/app.module.js';
import { appConfigSchema, uploadTransferPath } from '../src/config/app-config.js';
import {
  CLEAN_IMPORT_SOURCES_QUEUE,
  ERASE_DELETED_ORGANIZATIONS_QUEUE,
  PURGE_UPLOAD_RECEIPTS_QUEUE,
  RECONCILE_ATTACHMENT_OBJECTS_QUEUE,
  RECONCILE_PROFILE_MEDIA_QUEUE,
  RECONCILE_STORAGE_ENTITLEMENTS_QUEUE,
  RECOVER_DELETED_ORGANIZATIONS_QUEUE,
  SWEEP_ATTACHMENT_CLEANUP_QUEUE,
  SWEEP_PROFILE_MEDIA_QUEUE,
} from '../src/config/job-queues.js';
import {
  noStoreProfileMediaErrors,
  profileMediaPaths,
} from '../src/infrastructure/http/no-store-profile-media.middleware.js';
import { noStoreIntakeAttachmentParserErrors } from '../src/infrastructure/http/no-store-intake-attachments.middleware.js';
import { UploadTransferTicket } from '../src/infrastructure/object-storage/upload-transfer-ticket.js';
import type { AttachmentObjectStore } from '../src/modules/attachments/application/ports/outbound/object-storage/attachment/attachment-object-store.port.js';
import { CleanPurgedTask } from '../src/modules/attachments/application/use-cases/commands/attachment/clean-purged-task/clean-purged-task.use-case.js';
import { CleanAttachmentObjects } from '../src/modules/attachments/application/use-cases/commands/attachment/clean-attachment-objects/clean-attachment-objects.use-case.js';
import { ReconcileStorageEntitlements } from '../src/modules/attachments/application/use-cases/commands/attachment/reconcile-storage-entitlements/reconcile-storage-entitlements.use-case.js';
import { ReconcileStorageEntitlementsHandler } from '../src/modules/attachments/presentation/jobs/handlers/attachment/reconcile-storage-entitlements.handler.js';
import { StartAttachmentUpload } from '../src/modules/attachments/application/use-cases/commands/attachment/start-attachment-upload/start-attachment-upload.use-case.js';
import { IntakeAttachment } from '../src/modules/attachments/domain/aggregates/intake-attachment/intake-attachment.aggregate.js';
import { UploadReceiptCodec } from '../src/modules/attachments/infrastructure/adapters/crypto/upload-receipt.codec.js';
import { PostgresAttachmentRuntime } from '../src/modules/attachments/infrastructure/adapters/runtime/postgres-attachment-runtime.adapter.js';
import { DrizzleAttachmentCleanupDiscovery } from '../src/modules/attachments/infrastructure/persistence/drizzle/repositories/attachment/drizzle-attachment-cleanup-discovery.repository.js';
import { DrizzleAttachmentReader } from '../src/modules/attachments/infrastructure/persistence/drizzle/repositories/attachment/drizzle-attachment-reader.repository.js';
import {
  DrizzleAttachmentReconciliation,
  DrizzleIntakeAttachmentReconciliation,
} from '../src/modules/attachments/infrastructure/persistence/drizzle/repositories/attachment/drizzle-attachment-reconciliation.repository.js';
import { DrizzleAttachmentTransaction } from '../src/modules/attachments/infrastructure/persistence/drizzle/repositories/attachment/drizzle-attachment-transaction.repository.js';
import { DrizzleEntitlementReconciliationCursor } from '../src/modules/attachments/infrastructure/persistence/drizzle/repositories/attachment/drizzle-entitlement-reconciliation-cursor.repository.js';
import { DrizzleExpiredUploadReceipts } from '../src/modules/attachments/infrastructure/persistence/drizzle/repositories/attachment/drizzle-expired-upload-receipts.repository.js';
import { DrizzleIntakeAttachmentTransaction } from '../src/modules/attachments/infrastructure/persistence/drizzle/repositories/attachment/drizzle-intake-attachment-transaction.repository.js';
import { DrizzleBillingAttachmentUsageReader } from '../src/modules/attachments/infrastructure/persistence/drizzle/repositories/billing/drizzle-billing-attachment-usage.repository.js';
import { DrizzleAttachmentSearchProjectionReader } from '../src/modules/attachments/infrastructure/persistence/drizzle/repositories/search-projection/drizzle-attachment-search-projection-reader.repository.js';
import { attachmentTaskTombstones } from '../src/modules/attachments/infrastructure/persistence/drizzle/schemas/attachment/attachment-task-tombstones.schema.js';
import { attachments } from '../src/modules/attachments/infrastructure/persistence/drizzle/schemas/attachment/attachments.schema.js';
import { DrizzleAttachmentCleanupUnitOfWork } from '../src/modules/attachments/infrastructure/persistence/drizzle/transactions/attachment/drizzle-attachment-cleanup.unit-of-work.js';
import { AbandonProfileMedia } from '../src/modules/profile-media/application/use-cases/commands/media/abandon-profile-media/abandon-profile-media.use-case.js';
import { ApplyProfileMediaChange } from '../src/modules/profile-media/application/use-cases/commands/media/apply-profile-media-change/apply-profile-media-change.use-case.js';
import { SignProfileMediaTransfer } from '../src/modules/profile-media/application/use-cases/commands/media/sign-profile-media-transfer/sign-profile-media-transfer.use-case.js';
import { ProfileMediaUpload } from '../src/modules/profile-media/domain/aggregates/media/profile-media-upload.aggregate.js';
import { AesProfileMediaReceiptCipher } from '../src/modules/profile-media/infrastructure/adapters/crypto/aes-profile-media-receipt-cipher.adapter.js';
import { S3ProfileMediaObjects } from '../src/modules/profile-media/infrastructure/adapters/object-storage/s3-profile-media-objects.adapter.js';
import { PostgresProfileMediaRuntime } from '../src/modules/profile-media/infrastructure/adapters/runtime/postgres-profile-media-runtime.adapter.js';
import {
  deleteExpiredProfileMediaReceipts,
  DrizzleProfileMediaCleanupTransaction,
} from '../src/modules/profile-media/infrastructure/persistence/drizzle/repositories/media/drizzle-profile-media-cleanup-transaction.repository.js';
import { DrizzleProfileMediaReconciliation } from '../src/modules/profile-media/infrastructure/persistence/drizzle/repositories/media/drizzle-profile-media-reconciliation.repository.js';
import { DrizzleProfileMediaTransaction } from '../src/modules/profile-media/infrastructure/persistence/drizzle/repositories/media/drizzle-profile-media-transaction.repository.js';
import { ReceiveUploadTransfer } from '../src/modules/upload-transfers/application/use-cases/commands/transfers/receive-upload-transfer/receive-upload-transfer.use-case.js';
import { LocalUploadTransfer } from '../src/modules/upload-transfers/infrastructure/adapters/object-storage/local-upload-transfer.adapter.js';
import { createLocalUploadTransferApplication } from '../src/modules/upload-transfers/upload-transfers.module.js';
import { AttachmentOrganizationDeleted } from '../src/modules/attachments/application/models/attachment/attachment-organization-deleted.model.js';
import { ApplyStorageEntitlement } from '../src/modules/attachments/application/use-cases/commands/attachment/apply-storage-entitlement/apply-storage-entitlement.use-case.js';
import { EraseOrganizationAttachments } from '../src/modules/attachments/application/use-cases/commands/organization-erasure/erase-organization-attachments/erase-organization-attachments.use-case.js';
import { DrizzleAttachmentOrganizationErasure } from '../src/modules/attachments/infrastructure/persistence/drizzle/repositories/organization-erasure/drizzle-attachment-organization-erasure.repository.js';
import type { OrganizationErasurePhase } from '../src/modules/organization-deletion/application/models/deletion/organization-erasure-phase.model.js';
import { ApplyOrganizationDeletion } from '../src/modules/organization-deletion/application/use-cases/commands/deletion/apply-organization-deletion/apply-organization-deletion.use-case.js';
import { EraseDeletedOrganizations } from '../src/modules/organization-deletion/application/use-cases/commands/deletion/erase-deleted-organizations/erase-deleted-organizations.use-case.js';
import { RecoverDeletedOrganizations } from '../src/modules/organization-deletion/application/use-cases/commands/deletion/recover-deleted-organizations/recover-deleted-organizations.use-case.js';
import { DrizzleOrganizationErasureQueue } from '../src/modules/organization-deletion/infrastructure/persistence/drizzle/repositories/deletion/drizzle-organization-erasure-queue.repository.js';
import { EraseOrganizationLogo } from '../src/modules/profile-media/application/use-cases/commands/media/erase-organization-logo/erase-organization-logo.use-case.js';
import type { ImportSourceObjects } from '../src/modules/import-sources/application/ports/outbound/object-storage/source/import-source-objects.port.js';
import { CleanImportSources } from '../src/modules/import-sources/application/use-cases/commands/source/clean-import-sources/clean-import-sources.use-case.js';
import { DeleteImportSource } from '../src/modules/import-sources/application/use-cases/commands/source/delete-import-source/delete-import-source.use-case.js';
import { SignImportSourceTransfer } from '../src/modules/import-sources/application/use-cases/commands/source/sign-import-source-transfer/sign-import-source-transfer.use-case.js';
import { ReadImportSource } from '../src/modules/import-sources/application/use-cases/queries/source/read-import-source/read-import-source.use-case.js';
import { ImportSourceError } from '../src/modules/import-sources/domain/errors/source/import-source.error.js';
import { AesImportSourceReceiptCipher } from '../src/modules/import-sources/infrastructure/adapters/crypto/aes-import-source-receipt-cipher.adapter.js';
import { EraseOrganizationImportSources } from '../src/modules/import-sources/application/use-cases/commands/source/erase-organization-import-sources/erase-organization-import-sources.use-case.js';
import { FenceOrganizationImportSources } from '../src/modules/import-sources/application/use-cases/commands/source/fence-organization-import-sources/fence-organization-import-sources.use-case.js';
import { EraseFencedOrganizations } from '../src/modules/import-sources/application/use-cases/commands/source/erase-fenced-organizations/erase-fenced-organizations.use-case.js';
import { ImportSourceUnavailable } from '../src/modules/import-sources/application/models/source/import-source-unavailable.model.js';
import { DrizzleImportSourceFenceQueue } from '../src/modules/import-sources/infrastructure/persistence/drizzle/repositories/source/drizzle-import-source-fence-queue.repository.js';
import { ReconcileImportSourceFencesHandler } from '../src/modules/organization-deletion/presentation/jobs/handlers/deletion/reconcile-import-source-fences.handler.js';
import { organizationDeletions } from '../src/modules/organization-deletion/infrastructure/persistence/drizzle/schemas/deletion/organization-deletions.schema.js';
import { DrizzleImportSourceCleanup } from '../src/modules/import-sources/infrastructure/persistence/drizzle/repositories/source/drizzle-import-source-cleanup.repository.js';
import {
  importSourceOrganizationFences,
  importSources,
} from '../src/modules/import-sources/infrastructure/persistence/drizzle/schemas/source/import-sources.schema.js';
import { DrizzleImportSourceUnitOfWork } from '../src/modules/import-sources/infrastructure/persistence/drizzle/transactions/source/drizzle-import-source.unit-of-work.js';
import { DrizzleProfileMediaOrganizationErasure } from '../src/modules/profile-media/infrastructure/persistence/drizzle/repositories/media/drizzle-profile-media-organization-erasure.repository.js';

// The service as main.ts assembles it, on a disposable PostgreSQL and NATS.
// `@cadenway/nest-testing` does not export its container fixtures yet and a service never depends
// on `testcontainers` itself, so the dependencies are those of compose.dev.yaml, started as a
// throwaway Compose project on free ports: PostgreSQL with the two roles of cadenway-ops, NATS with
// its authorization (the `storage` user, its subjects, the inbox prefix `_INBOX.storage`) and its
// three streams.

/** Compose file of the development dependencies. */
const composeFile: string = fileURLToPath(new URL('../compose.dev.yaml', import.meta.url));

/** Throwaway project name: it never touches the data of the developer's own dev stack. */
const project = `cadenway-storage-service-test-${String(process.pid)}`;

/**
 * Host port of NATS. Fixed for the run, unlike the ephemeral port of PostgreSQL: the service must
 * find NATS at the same address after the test restarts it, and Docker gives an ephemeral mapping a
 * new port at each start.
 */
let natsHostPort = '0';

/** Atelier Nord, the organization of the mockup. */
const atelierNordId = '01938f6e-6d1a-7c3e-9a51-2f0c4b8d7e10';

/** Another organization, which must never see a row of Atelier Nord. */
const otherOrganizationId = '01938f6e-0000-7000-8000-000000000002';

/** Camille Martin (CM), the member of Atelier Nord the mockup signs in as. */
const camilleMartinId = '01938f6e-8a42-7d5b-b2c9-5e1f3a6d9c24';

/** The tables of the platform module, as the kit names them. */
const platformTables = [
  'event_versions',
  'idempotency_keys',
  'outbox_events',
  'processed_events',
] as const;

/** Tables owned by the attachments module, in PostgreSQL name order. */
const attachmentTables = [
  'attachment_candidates',
  'attachment_organization_tombstones',
  'attachment_reconciliation_cursors',
  'attachment_task_tombstones',
  'attachment_upload_claims',
  'attachments',
  'intake_attachment_candidates',
  'intake_attachment_upload_claims',
  'intake_attachments',
  'storage_byte_entitlements',
  'storage_entitlement_reconciliation_cursors',
] as const;

const profileTables = [
  'profile_media_cursors',
  'profile_media_objects',
  'profile_media_owners',
  'profile_media_receipts',
  'profile_media_uploads',
] as const;

const serviceTables = [
  ...attachmentTables,
  ...platformTables,
  ...profileTables,
  'import_source_organization_fences',
  'import_sources',
  'organization_deletion_cursors',
  'organization_deletions',
  'upload_transfer_uses',
].sort();
const appliedMigrations = 13;

/**
 * Runs `docker compose` on the throwaway project.
 *
 * @param args - Compose command and its arguments.
 * @returns The standard output.
 */
function compose(...args: readonly string[]): string {
  return execFileSync(
    'docker',
    ['compose', '--project-name', project, '--file', composeFile, ...args],
    {
      encoding: 'utf8',
      env: { ...process.env, DEV_POSTGRES_PORT: '0', DEV_NATS_PORT: natsHostPort },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
}

/**
 * Runs the NATS command line of the `nats-streams` container against the broker of the project.
 *
 * @param env - Variables that replace the `admin` credentials of the container for this call.
 * @param args - Arguments of the `nats` command.
 * @returns Whether the broker accepted the command.
 */
function brokerAccepts(env: Readonly<Record<string, string>>, ...args: readonly string[]): boolean {
  const variables = Object.entries(env).flatMap(([name, value]) => ['--env', `${name}=${value}`]);
  try {
    compose('exec', '-T', ...variables, 'nats-streams', 'nats', '--timeout', '2s', ...args);
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds a port of the loopback interface that nothing listens on.
 *
 * @returns A free port, released before it is returned.
 */
async function freePort(): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (address === null || typeof address === 'string') {
          reject(new Error('The probe server has no TCP address.'));
        } else {
          resolve(String(address.port));
        }
      });
    });
  });
}

/**
 * Reads the published host port of a service of the project.
 *
 * @param service - Compose service.
 * @param port - Port inside the container.
 * @returns The host port.
 */
function hostPort(service: string, port: string): string {
  return compose('port', service, port).trim().split(':').at(-1) ?? '';
}

/**
 * Creates an Ed25519 key pair in the JWK forms the internal token uses.
 *
 * @returns The public key for the verifier and the private key for a signer.
 */
function keyPair(): {
  readonly publicJwk: Ed25519PublicJwk;
  readonly privateJwk: Ed25519PrivateJwk;
} {
  const { x, d } = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  if (x === undefined || d === undefined) {
    throw new Error('Node returned an Ed25519 JWK without its key material.');
  }
  const publicJwk: Ed25519PublicJwk = { kty: 'OKP', crv: 'Ed25519', x, kid: 'test-api-gateway' };
  return { publicJwk, privateJwk: { ...publicJwk, d } };
}

/**
 * The organization context of a member of an organization, as the internal token gives it.
 *
 * @param organizationId - Organization of the context.
 * @returns The context the tenant runner reads.
 */
function memberOf(organizationId: string): OrganizationContext {
  return {
    organizationId,
    actor: { type: 'user', id: camilleMartinId },
    role: null,
    scopes: [],
  };
}

/**
 * Applies the migrations with `src/migrate.ts`, the entry point of the migration container, as
 * the migrator role. Each call imports the module afresh, as each container start runs it once.
 */
async function runMigrator(): Promise<void> {
  vi.resetModules();
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    await import('../src/migrate.js');
  } finally {
    log.mockRestore();
  }
}

/** Sets up the release preceding the lease expansion. */
async function runPreLeaseMigrations(client: pg.Pool): Promise<void> {
  const source = fileURLToPath(new URL('../migrations', import.meta.url));
  const journal = JSON.parse(await readFile(join(source, 'meta', '_journal.json'), 'utf8')) as {
    readonly version: string;
    readonly dialect: string;
    readonly entries: readonly { readonly tag: string }[];
  };
  const entries = journal.entries.slice(0, 9);
  if (entries.at(-1)?.tag !== '0008_one_shot_upload_transfers') {
    throw new Error('Pre-lease migration history is missing.');
  }
  const folder = await mkdtemp(join(tmpdir(), 'storage-migration-test-'));
  const meta = join(folder, 'meta');
  await mkdir(meta);
  try {
    for (const { tag } of entries) await cp(join(source, `${tag}.sql`), join(folder, `${tag}.sql`));
    await writeFile(join(meta, '_journal.json'), JSON.stringify({ ...journal, entries }));
    await migrate(drizzle({ client }), { migrationsFolder: folder });
  } finally {
    await rm(join(meta, '_journal.json'), { force: true });
    for (const { tag } of entries) await rm(join(folder, `${tag}.sql`), { force: true });
    await rmdir(meta);
    await rmdir(folder);
  }
}

/** Releases the shutdown held by `ShutdownGate`. */
let releaseShutdown: () => void = () => undefined;

/** Settles once `releaseShutdown` is called. */
const shutdownReleased = new Promise<void>((resolve) => {
  releaseShutdown = resolve;
});

/**
 * Holds the shutdown after readiness turned down and before the listener closes, the way a slow
 * handler or relay pass would, so the probes can be read during the stop.
 */
@Injectable()
class ShutdownGate implements BeforeApplicationShutdown {
  public async beforeApplicationShutdown(): Promise<void> {
    await shutdownReleased;
  }
}

/** A route of the application that declares no exemption, like every business route will. */
@Controller('internal/v1/wiring-probe')
class WiringProbeController {
  @Get()
  public probe(): { readonly reached: true } {
    return { reached: true };
  }
}

describe('storage-service wiring', () => {
  const gateway = keyPair();
  const storageSigningKey = keyPair();
  // Billing's getBillingEntitlementInternal: the entitlement of the organization the signed token
  // names, when the scenario gives one, and the claims of the tokens it received.
  const billingAnswers = new Map<string, Record<string, unknown>>();
  const billingClaims: string[] = [];
  const billing = createHttpServer((incoming, outgoing) => {
    const token = (incoming.headers.authorization ?? '').replace(/^Bearer /u, '');
    const claims = Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8');
    billingClaims.push(claims);
    const organizationId = [...billingAnswers.keys()].find((id) => claims.includes(id));
    const answer = organizationId === undefined ? undefined : billingAnswers.get(organizationId);
    outgoing.setHeader('Cache-Control', 'private, no-store');
    if (incoming.url !== '/internal/v1/billing/entitlement' || answer === undefined) {
      // An answer that confirms nothing, without opening the circuit breaker of the client, which
      // five server errors in a row would open for every organization.
      outgoing.writeHead(409, { 'Content-Type': 'application/problem+json' });
      outgoing.end(JSON.stringify({ status: 409, code: 'test.unconfirmed' }));
      return;
    }
    outgoing.writeHead(200, { 'Content-Type': 'application/json' });
    outgoing.end(JSON.stringify(answer));
  });
  // Organization's listDeletedOrganizationsInternal: the page of each cursor the scenario gives
  // (`start` for the first one), a refused cursor otherwise, and the requests it received.
  const deletedOrganizationPages = new Map<string, Record<string, unknown>>();
  const organizationRequests: { readonly url: string; readonly claims: string }[] = [];
  const organization = createHttpServer((incoming, outgoing) => {
    const token = (incoming.headers.authorization ?? '').replace(/^Bearer /u, '');
    const url = new URL(incoming.url ?? '/', 'http://organization-service');
    organizationRequests.push({
      url: `${url.pathname}${url.search}`,
      claims: Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'),
    });
    const page = deletedOrganizationPages.get(url.searchParams.get('cursor') ?? 'start');
    outgoing.setHeader('Cache-Control', 'private, no-store');
    if (url.pathname !== '/internal/v1/deleted-organizations' || page === undefined) {
      outgoing.writeHead(400, { 'Content-Type': 'application/problem+json' });
      outgoing.end(JSON.stringify({ status: 400, code: 'request.invalid' }));
      return;
    }
    outgoing.writeHead(200, { 'Content-Type': 'application/json' });
    outgoing.end(JSON.stringify(page));
  });
  let app: NestExpressApplication | undefined;
  let signer: InternalTokenSigner;
  let migrator: pg.Pool;
  let priorMigrations: readonly { readonly applied: string; readonly hash: string }[];

  /**
   * The running application.
   *
   * @returns The application created in `beforeAll`.
   */
  function service(): NestExpressApplication {
    if (app === undefined) {
      throw new Error('The application did not start.');
    }
    return app;
  }

  beforeAll(async () => {
    natsHostPort = await freePort();
    compose(
      'up',
      '--detach',
      '--wait',
      '--wait-timeout',
      '120',
      'postgres',
      'nats',
      'nats-streams',
    );
    const postgresPort = hostPort('postgres', '5432');

    vi.stubEnv(
      'MIGRATION_DATABASE_URL',
      `postgres://storage_migrator:storage_migrator@127.0.0.1:${postgresPort}/storage`,
    );
    migrator = new pg.Pool({
      connectionString: `postgres://storage_migrator:storage_migrator@127.0.0.1:${postgresPort}/storage`,
      max: 1,
      // Kept open for the whole run, so the stop of PostgreSQL below always reaches it.
      idleTimeoutMillis: 0,
    });
    // The client is terminated (57P01) when a test stops PostgreSQL; the pool reports it as an
    // `error` event, which would otherwise be an uncaught exception.
    migrator.on('error', () => undefined);
    await runPreLeaseMigrations(migrator);
    const { rows } = await migrator.query<{ applied: string; hash: string }>(
      'select created_at as applied, hash from drizzle.__drizzle_migrations order by created_at',
    );
    priorMigrations = rows;
    await runMigrator();

    vi.stubEnv('PORT', '3015');
    vi.stubEnv('LOG_PRETTY', 'false');
    vi.stubEnv(
      'DATABASE_URL',
      `postgres://storage_app:storage_app@127.0.0.1:${postgresPort}/storage`,
    );
    vi.stubEnv('NATS_URL', `nats://127.0.0.1:${natsHostPort}`);
    vi.stubEnv('NATS_USER', 'storage');
    vi.stubEnv('NATS_PASSWORD', 'storage');
    vi.stubEnv('STORAGE_BILLING_ENTITLEMENTS_ENABLED', 'true');
    await new Promise<void>((resolve) => billing.listen(0, '127.0.0.1', resolve));
    const billingAddress = billing.address();
    if (billingAddress === null || typeof billingAddress === 'string') {
      throw new Error('The fake Billing has no address.');
    }
    // The reconciliation is built (its Billing client is configured) but not scheduled: the tests
    // drive it directly, and no scheduled run ever races them.
    vi.stubEnv('BILLING_SERVICE_URL', `http://127.0.0.1:${String(billingAddress.port)}`);
    vi.stubEnv(
      'STORAGE_SERVICE_INTERNAL_TOKEN_PRIVATE_JWK',
      JSON.stringify({ ...storageSigningKey.privateJwk, kid: 'test-storage-service' }),
    );
    await new Promise<void>((resolve) => organization.listen(0, '127.0.0.1', resolve));
    const organizationAddress = organization.address();
    if (organizationAddress === null || typeof organizationAddress === 'string') {
      throw new Error('The fake Organization has no address.');
    }
    // The deletion consumers run; both jobs are unscheduled below, so the tests drive them.
    vi.stubEnv('STORAGE_ORGANIZATION_DELETION_ENABLED', 'true');
    vi.stubEnv('ORGANIZATION_SERVICE_URL', `http://127.0.0.1:${String(organizationAddress.port)}`);
    vi.stubEnv('INTERNAL_TOKEN_AUDIENCE', 'storage-service');
    vi.stubEnv(
      'INTERNAL_TOKEN_TRUSTED_ISSUERS',
      JSON.stringify({ 'api-gateway': [gateway.publicJwk] }),
    );
    @Module({
      imports: [AppModule],
      controllers: [WiringProbeController],
      providers: [ShutdownGate],
    })
    class ProbedApplicationModule {}

    // As main.ts: the configuration is read inside the start-up, never when a module is imported.
    const config = loadConfig(appConfigSchema);
    app = await createApplication(ProbedApplicationModule, {
      service: 'storage-service',
      config,
      internalToken: {
        verifier: {
          audience: config.INTERNAL_TOKEN_AUDIENCE,
          trustedIssuers: config.INTERNAL_TOKEN_TRUSTED_ISSUERS,
        },
      },
      logDestination: { write: (): void => undefined },
    });
    app.use('/internal/v1/intake-publications', noStoreIntakeAttachmentParserErrors);
    app.use(profileMediaPaths, noStoreProfileMediaErrors);
    await app.init();
    const scheduler = app.get(JobScheduler);
    await scheduler.unschedule(ERASE_DELETED_ORGANIZATIONS_QUEUE, { key: 'minutely' });
    await scheduler.unschedule(RECOVER_DELETED_ORGANIZATIONS_QUEUE, { key: 'ten-minutes' });
    signer = await InternalTokenSigner.create({
      issuer: 'api-gateway',
      privateJwk: gateway.privateJwk,
    });
  });

  afterAll(async () => {
    try {
      releaseShutdown();
      await app?.close();
      await migrator.end();
      await new Promise<void>((resolve) => {
        billing.close(() => {
          resolve();
        });
      });
      await new Promise<void>((resolve) => {
        organization.close(() => {
          resolve();
        });
      });
    } finally {
      vi.unstubAllEnvs();
      compose('down', '--volumes', '--remove-orphans');
    }
  });

  it('upgrades the previous release as the migrator role, which owns the service tables', async () => {
    const tables = await migrator.query<{ tablename: string; tableowner: string }>(
      `select tablename, tableowner from pg_tables where schemaname = 'public' order by tablename`,
    );
    const journal = await migrator.query<{ applied: string; hash: string }>(
      'select created_at as applied, hash from drizzle.__drizzle_migrations order by created_at',
    );

    expect(tables.rows).toEqual(
      serviceTables.map((tablename) => ({
        tablename,
        tableowner: 'storage_migrator',
      })),
    );
    expect(priorMigrations).toHaveLength(9);
    expect(journal.rows).toHaveLength(appliedMigrations);
    expect(journal.rows.slice(0, 9)).toEqual(priorMigrations);
  });

  it('finalizes the expiry index and both outbox checks', async () => {
    const index = await migrator.query<{ indisvalid: boolean }>(
      `select indisvalid from pg_index
       where indexrelid = 'public.outbox_events_lease_expiry_index'::regclass`,
    );
    expect(index.rows).toEqual([{ indisvalid: true }]);
    const checks = await migrator.query<{ conname: string; convalidated: boolean }>(
      `select conname, convalidated from pg_constraint
       where conrelid = 'public.outbox_events'::regclass
         and conname in ('outbox_events_status_check', 'outbox_events_lease_check')
       order by conname`,
    );
    expect(checks.rows).toEqual([
      { conname: 'outbox_events_lease_check', convalidated: true },
      { conname: 'outbox_events_status_check', convalidated: true },
    ]);
  });

  it('applies nothing when the migrator runs again', async () => {
    await runMigrator();

    const journal = await migrator.query<{ applied: number }>(
      'select count(*)::int as applied from drizzle.__drizzle_migrations',
    );
    expect(journal.rows).toEqual([{ applied: appliedMigrations }]);
  });

  it('provisions all scheduled cleanup queues with the migrator', async () => {
    const expected = [
      CLEAN_IMPORT_SOURCES_QUEUE,
      ERASE_DELETED_ORGANIZATIONS_QUEUE,
      PURGE_UPLOAD_RECEIPTS_QUEUE,
      RECONCILE_ATTACHMENT_OBJECTS_QUEUE,
      RECONCILE_PROFILE_MEDIA_QUEUE,
      RECONCILE_STORAGE_ENTITLEMENTS_QUEUE,
      RECOVER_DELETED_ORGANIZATIONS_QUEUE,
      SWEEP_ATTACHMENT_CLEANUP_QUEUE,
      SWEEP_PROFILE_MEDIA_QUEUE,
    ];
    const queues = await migrator.query<{ name: string }>(
      'select name from pgboss.queue where name = any($1::text[]) order by name',
      [expected],
    );

    expect(queues.rows.map((queue) => queue.name)).toEqual(expected);
  });

  it('forces row-level security on media tables and the platform outbox', async () => {
    const tables = await migrator.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `select relname, relrowsecurity, relforcerowsecurity
         from pg_class
        where relnamespace = 'public'::regnamespace and relkind = 'r'
        order by relname`,
    );
    const policies = await migrator.query<{ tablename: string; policyname: string }>(
      `select tablename, policyname from pg_policies where schemaname = 'public' order by tablename`,
    );

    expect(tables.rows).toEqual(
      serviceTables.map((relname) => ({
        relname,
        relrowsecurity: relname !== 'processed_events',
        relforcerowsecurity: relname !== 'processed_events',
      })),
    );
    expect(policies.rows).toEqual(
      serviceTables
        .filter((table) => table !== 'processed_events')
        .map((tablename) => ({
          tablename,
          policyname:
            tablename === 'attachment_reconciliation_cursors'
              ? 'attachment_reconciliation_system_access'
              : tablename === 'storage_entitlement_reconciliation_cursors'
                ? 'storage_entitlement_reconciliation_system_access'
                : tablename === 'profile_media_cursors'
                  ? 'profile_media_cursors_system_access'
                  : tablename === 'organization_deletion_cursors'
                    ? 'organization_deletion_cursors_system_access'
                    : tablename === 'upload_transfer_uses'
                      ? 'upload_transfer_uses_system_only'
                      : `${tablename}_organization_isolation`,
        })),
    );
  });

  it('uses each staging grant once and makes uncertain S3 writes terminal', async () => {
    const writes: Buffer[] = [];
    let responseStatus = 200;
    const bucket = createHttpServer((incoming, response) => {
      const chunks: Buffer[] = [];
      incoming.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      incoming.on('end', () => {
        writes.push(Buffer.concat(chunks));
        response.statusCode = responseStatus;
        response.end();
      });
    });
    bucket.listen(0, '127.0.0.1');
    await once(bucket, 'listening');
    const address = bucket.address();
    if (address === null || typeof address === 'string') throw new Error('Missing test S3 port');
    const endpoint = `http://127.0.0.1:${String(address.port)}`;
    const transferUrl = `http://127.0.0.1${uploadTransferPath}`;
    const config = loadConfig(appConfigSchema, {
      ...process.env,
      LOG_LEVEL: 'silent',
      S3_ENDPOINT: endpoint,
      S3_PUBLIC_ENDPOINT: endpoint,
      S3_REGION: 'us-east-1',
      S3_BUCKET: 'transfer-tests',
      S3_ACCESS_KEY_ID: 'fixture',
      S3_SECRET_ACCESS_KEY: 'fixture',
      S3_FORCE_PATH_STYLE: 'true',
      STORAGE_UPLOAD_TRANSFER_MODE: 'local-one-shot',
      STORAGE_UPLOAD_TRANSFER_URL: transferUrl,
      STORAGE_UPLOAD_RECEIPT_KEYS: JSON.stringify({
        activeKeyId: 'fixture',
        keys: [{ id: 'fixture', key: randomBytes(32).toString('base64url') }],
      }),
    });
    const storage = config.objectStorage;
    if (storage === undefined) throw new Error('Missing test S3 configuration');
    const work: SystemTransactionRunner = service().get(SystemTransactionRunner);
    const transfers = new LocalUploadTransfer(work, storage);
    let relay: NestExpressApplication | undefined;
    try {
      relay = await createLocalUploadTransferApplication(
        config,
        new ReceiveUploadTransfer(transfers),
      );
      await relay.listen(0, '127.0.0.1');
      const server = relay.getHttpServer();
      await request(service().getHttpServer()).post(uploadTransferPath).expect(404);
      await request(server).get('/health/ready').expect(404);
      const ticketMaker = new UploadTransferTicket(transferUrl, storage.receiptKeys);
      const issue = (key: string, expiresAt = new Date(Date.now() + 60_000)): string => {
        const ticket = ticketMaker.issue({
          key,
          expiresAt: expiresAt.toISOString(),
          contentType: 'text/plain',
          sizeBytes: 3,
        }).fields.ticket;
        if (ticket === undefined) throw new Error('Missing test transfer ticket');
        return ticket;
      };
      const upload = (ticket: string, content = 'abc') =>
        request(server)
          .post(uploadTransferPath)
          .field('ticket', ticket)
          .attach('file', Buffer.from(content), {
            filename: 'test.txt',
            contentType: 'text/plain',
          });
      const key = `intake/${randomUUID()}`;
      const ticket = issue(key);
      await upload(ticket, 'ab')
        .expect('Content-Type', /application\/problem\+json/u)
        .expect(400);
      await upload(issue(`intake/${randomUUID()}`, new Date(Date.now() - 10_000))).expect(400);
      expect(writes).toHaveLength(0);
      const outcomes = await Promise.all([upload(ticket), upload(issue(key))]);
      expect(outcomes.map(({ status }) => status).sort()).toEqual([204, 409]);
      await upload(ticket).expect(409);
      expect(writes).toEqual([Buffer.from('abc')]);

      responseStatus = 503;
      const uncertain = issue(`intake/${randomUUID()}`);
      await upload(uncertain).expect(503);
      await upload(uncertain).expect(409);
      expect(writes).toEqual([Buffer.from('abc'), Buffer.from('abc')]);
    } finally {
      await relay?.close();
      transfers.onApplicationShutdown();
      await new Promise<void>((resolve) => {
        bucket.close(() => {
          resolve();
        });
      });
    }
  });

  it('keeps account media out of logo tenant transactions and isolates organization logo owners', async () => {
    const system: SystemTransactionRunner = service().get(SystemTransactionRunner);
    const tenant: TenantTransactionRunner = service().get(TenantTransactionRunner);
    const expectedLogo = { owner_kind: 'organization-logo', owner_id: atelierNordId };
    await system.run((scope) =>
      scope.client.query(
        `insert into profile_media_owners (organization_id, owner_kind, owner_id)
         values (null, 'avatar', $1), ($2, 'organization-logo', $2)`,
        [camilleMartinId, atelierNordId],
      ),
    );

    try {
      const read = (organizationId: string) =>
        runWithOrganizationContext(memberOf(organizationId), () =>
          tenant.run(async (scope) => {
            const result = await scope.client.query(
              `select owner_kind, owner_id from profile_media_owners
               where owner_id in ($1, $2) order by owner_kind`,
              [camilleMartinId, atelierNordId],
            );
            return result.rows;
          }),
        );
      await expect(read(atelierNordId)).resolves.toEqual([expectedLogo]);
      await expect(read(otherOrganizationId)).resolves.toEqual([]);
      await expect(
        runWithOrganizationContext(memberOf(otherOrganizationId), () =>
          tenant.run((scope) =>
            scope.client.query(
              `insert into profile_media_owners (organization_id, owner_kind, owner_id)
                values (null, 'avatar', $1)`,
              [otherOrganizationId],
            ),
          ),
        ),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await system.run((scope) =>
        scope.client.query('delete from profile_media_owners where owner_id in ($1, $2)', [
          camilleMartinId,
          atelierNordId,
        ]),
      );
    }
  });

  it('preserves the largest published owner generation and retires explicitly stale assets', async () => {
    const owner = { kind: 'avatar', id: '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b43' } as const;
    const retired = '019a7006-2c3d-7e4f-8a5b-6c7d8e9f0a33';
    const stale = '019a7006-2c3d-7e4f-8a5b-6c7d8e9f0a34';
    const explicitlyReplaced = '019a7006-2c3d-7e4f-8a5b-6c7d8e9f0a35';
    const change = service().get(ApplyProfileMediaChange);
    const system: SystemTransactionRunner = service().get(SystemTransactionRunner);
    await system.run(async (scope) => {
      await change.execute({
        owner,
        generation: Number.MAX_SAFE_INTEGER,
        assetId: null,
        oldAssetId: retired,
      });
      await change.execute({
        owner,
        generation: Number.MAX_SAFE_INTEGER - 1,
        assetId: stale,
        oldAssetId: explicitlyReplaced,
      });
      const ownerState = await scope.client.query(
        'select generation::text as generation, asset_id from profile_media_owners where owner_id = $1',
        [owner.id],
      );
      expect(ownerState.rows).toEqual([
        { generation: String(Number.MAX_SAFE_INTEGER), asset_id: null },
      ]);
      const uploads = await scope.client.query(
        'select upload_id, status from profile_media_uploads where owner_id = $1 order by upload_id',
        [owner.id],
      );
      expect(uploads.rows).toEqual(
        [retired, stale, explicitlyReplaced].map((upload_id) => ({ upload_id, status: 'retired' })),
      );
      await scope.client.query('delete from profile_media_uploads where owner_id = $1', [owner.id]);
      await scope.client.query('delete from profile_media_owners where owner_id = $1', [owner.id]);
    });
  });

  it('retires an abandoned reservation without shortening staging expiry or signed receipt replay', async () => {
    const owner = { kind: 'avatar', id: '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b44' } as const;
    const uploadId = '019a7006-2c3d-7e4f-8a5b-6c7d8e9f0a36';
    const expiresAt = new Date(Date.now() + 3 * 60_000);
    const abandon = service().get(AbandonProfileMedia);
    const system: SystemTransactionRunner = service().get(SystemTransactionRunner);
    await system.run(async (scope) => {
      await scope.client.query(
        "insert into profile_media_owners (owner_kind, owner_id) values ('avatar', $1)",
        [owner.id],
      );
      await scope.client.query(
        `insert into profile_media_uploads
          (owner_kind, owner_id, upload_id, uploader_user_id, status, content_type, size_bytes, expires_at)
          values ('avatar', $1, $2, $1, 'pending', 'image/png', 12, $3)`,
        [owner.id, uploadId, expiresAt],
      );
      await scope.client.query(
        `insert into profile_media_objects
          (owner_kind, owner_id, upload_id, object_id, role, status, cleanup_after)
          values ('avatar', $1, $2, $2, 'staging', 'active', $3)`,
        [owner.id, uploadId, expiresAt],
      );
      await scope.client.query(
        `insert into profile_media_receipts
          (owner_kind, owner_id, upload_id, key_id, nonce, ciphertext, auth_tag, receipt_expires_at)
          values ('avatar', $1, $2, 'fixture', $3, $4, $5, $6)`,
        [owner.id, uploadId, Buffer.alloc(12), Buffer.from([1]), Buffer.alloc(16), expiresAt],
      );

      await abandon.execute({ owner, uploadId });
      const snapshot = await scope.client.query(
        `select u.status, o.status as object_status, o.cleanup_after, r.key_id
          from profile_media_uploads as u
          join profile_media_objects as o using (owner_kind, owner_id, upload_id)
          left join profile_media_receipts as r using (owner_kind, owner_id, upload_id)
          where u.owner_id = $1 and u.upload_id = $2`,
        [owner.id, uploadId],
      );
      expect(snapshot.rows).toEqual([
        { status: 'retired', object_status: 'fenced', cleanup_after: expiresAt, key_id: 'fixture' },
      ]);
      await deleteExpiredProfileMediaReceipts(scope, 20);
      const live = await scope.client.query(
        'select key_id from profile_media_receipts where owner_id = $1',
        [owner.id],
      );
      expect(live.rows).toEqual([{ key_id: 'fixture' }]);
      await scope.client.query(
        "update profile_media_receipts set receipt_expires_at = statement_timestamp() - interval '1 second' where owner_id = $1",
        [owner.id],
      );
      await deleteExpiredProfileMediaReceipts(scope, 20);
      const expired = await scope.client.query(
        'select key_id from profile_media_receipts where owner_id = $1',
        [owner.id],
      );
      expect(expired.rows).toEqual([]);

      const cleanup = new DrizzleProfileMediaCleanupTransaction(scope, owner);
      await scope.client.query(
        'update profile_media_owners set deleted = true, cleanup_requested = true where owner_id = $1',
        [owner.id],
      );
      expect(await cleanup.compactDeletedUploads(1)).toBe(0);
      await scope.client.query(
        "update profile_media_objects set status = 'cleaned' where owner_id = $1",
        [owner.id],
      );
      expect(await cleanup.compactDeletedUploads(1)).toBe(1);
      expect(await cleanup.finishDeletedOwner()).toBe(true);
      const fence = await scope.client.query(
        'select upload_id, status, uploader_user_id, content_type from profile_media_uploads where owner_id = $1',
        [owner.id],
      );
      expect(fence.rows).toEqual([
        { upload_id: uploadId, status: 'retired', uploader_user_id: null, content_type: null },
      ]);
      await scope.client.query('delete from profile_media_objects where owner_id = $1', [owner.id]);
      await scope.client.query('delete from profile_media_uploads where owner_id = $1', [owner.id]);
      await scope.client.query('delete from profile_media_owners where owner_id = $1', [owner.id]);
    });
  });
  it('releases one page of profile media leases without settling stale credentials', async () => {
    const owner = { kind: 'avatar', id: randomUUID() } as const;
    const uploadId = randomUUID();
    const objectIds = Array.from({ length: 4 }, () => randomUUID());
    const system: SystemTransactionRunner = service().get(SystemTransactionRunner);
    await system.run(async (scope) => {
      await scope.client.query(
        "insert into profile_media_owners (owner_kind, owner_id) values ('avatar', $1)",
        [owner.id],
      );
      await scope.client.query(
        `insert into profile_media_uploads (owner_kind, owner_id, upload_id, status)
         values ('avatar', $1, $2, 'retired')`,
        [owner.id, uploadId],
      );
      await scope.client.query(
        `insert into profile_media_objects
         (owner_kind, owner_id, upload_id, object_id, role, status, cleanup_after)
         select 'avatar', $1, $2, id, 'candidate', 'active', now() - interval '1 minute'
         from unnest($3::uuid[]) as objects(id)`,
        [owner.id, uploadId, objectIds],
      );

      const cleanup = new DrizzleProfileMediaCleanupTransaction(scope, owner);
      const [first, second, stale, differentLease] = await cleanup.claim(objectIds.length);
      if (!first || !second || !stale || !differentLease) throw new Error('Incomplete claim.');
      expect([first, second, stale, differentLease].map((lease) => lease.retention)).toEqual(
        Array.from({ length: objectIds.length }, () => 'preserve'),
      );
      await expect(
        cleanup.release([first, { ...second, owner: { ...owner, id: randomUUID() } }]),
      ).rejects.toThrow('Profile cleanup owner mismatch.');
      await cleanup.release([
        first,
        second,
        { ...stale, generation: stale.generation - 1 },
        { ...differentLease, leaseId: randomUUID() },
      ]);
      await cleanup.complete(first);
      await cleanup.complete(differentLease);
      const state = await scope.db.execute<{
        object_id: string;
        status: string;
        lease_id: string | null;
        generation: number;
        delayed: boolean;
      }>(sql`
        select object_id, status, lease_id, generation, cleanup_after > clock_timestamp() as delayed
        from profile_media_objects where owner_id = ${owner.id}
      `);
      const byObject = new Map(state.rows.map((row) => [row.object_id, row]));
      for (const release of [first, second]) {
        expect(byObject.get(release.objectId)).toMatchObject({
          status: 'fenced',
          lease_id: null,
          generation: release.generation + 1,
          delayed: true,
        });
      }
      expect(byObject.get(stale.objectId)).toMatchObject({
        status: 'fenced',
        lease_id: stale.leaseId,
        generation: stale.generation,
        delayed: false,
      });
      expect(byObject.get(differentLease.objectId)).toMatchObject({
        status: 'cleaned',
        lease_id: null,
        generation: differentLease.generation + 1,
        delayed: false,
      });
      await scope.client.query('delete from profile_media_objects where owner_id = $1', [owner.id]);
      await scope.client.query('delete from profile_media_uploads where owner_id = $1', [owner.id]);
      await scope.client.query('delete from profile_media_owners where owner_id = $1', [owner.id]);
    });
  });

  it('reconciles late profile media proofs only for definitively refused candidates', async () => {
    const owner = { kind: 'avatar', id: randomUUID() } as const;
    const uploadId = randomUUID();
    const [refused, uncertain, retained] = [randomUUID(), randomUUID(), randomUUID()] as const;
    const system: SystemTransactionRunner = service().get(SystemTransactionRunner);
    const tenant: TenantTransactionRunner = service().get(TenantTransactionRunner);
    const reconciliation = new DrizzleProfileMediaReconciliation(system, tenant);
    await system.run(async ({ client }) => {
      await client.query(
        "insert into profile_media_owners (owner_kind, owner_id) values ('avatar', $1)",
        [owner.id],
      );
      await client.query(
        `insert into profile_media_uploads (owner_kind, owner_id, upload_id, status)
         values ('avatar', $1, $2, 'retired')`,
        [owner.id, uploadId],
      );
      await client.query(
        `insert into profile_media_objects
         (owner_kind, owner_id, upload_id, object_id, role, status, retention, cleanup_after)
         values ('avatar', $1, $2, $3, 'candidate', 'cleaned', 'transient', now()),
                ('avatar', $1, $2, $4, 'candidate', 'cleaned', 'candidate', now()),
                ('avatar', $1, $2, $5, 'candidate', 'cleaned', 'preserve', now())`,
        [owner.id, uploadId, refused, uncertain, retained],
      );
    });
    try {
      const observations = await reconciliation.resolve(
        [refused, uncertain, retained, randomUUID()].map((objectId) => ({
          role: 'candidate',
          objectId,
          transientOnly: true,
        })),
      );
      expect(observations).toEqual([
        { role: 'candidate', objectId: refused, uploadId, kind: owner.kind, ownerId: owner.id },
      ]);
      expect(await reconciliation.requeue(owner, observations)).toBe(1);
      await system.run(async (scope) => {
        const cleanup = new DrizzleProfileMediaCleanupTransaction(scope, owner);
        expect(await cleanup.claim(3)).toEqual([
          expect.objectContaining({ objectId: refused, retention: 'transient' }),
        ]);
      });
    } finally {
      await system.run(async ({ client }) => {
        await client.query('delete from profile_media_objects where owner_id = $1', [owner.id]);
        await client.query('delete from profile_media_uploads where owner_id = $1', [owner.id]);
        await client.query('delete from profile_media_owners where owner_id = $1', [owner.id]);
      });
    }
  });

  it('isolates attachment metadata, candidates, purge records, upload claims and byte entitlements by organization', async () => {
    const tenant = service().get(TenantTransactionRunner);
    const attachmentId = randomUUID();
    const objectKey = `org/${atelierNordId}/${attachmentId}`;
    const publicationId = '019a7001-2b3c-7d4e-8f5a-6b7c8d9e0f12';
    const statements: readonly { readonly sql: string; readonly values: readonly unknown[] }[] = [
      {
        sql: `insert into attachments
          (organization_id, id, task_key, author_user_id, object_key, staging_object_key, file_name,
           content_type, size_bytes, status, version, reserved_at, expires_at)
          values ($1, $2, 'CAD-482', $3, $4, $4 || '/staging', 'sprint-14.pdf',
                  'application/pdf', 128, 'pending', 1, now(), now() + interval '5 minutes')`,
        values: [atelierNordId, attachmentId, camilleMartinId, objectKey],
      },
      {
        sql: `insert into attachment_candidates
          (organization_id, attachment_id, object_key, cleanup_after)
          values ($1, $2, $3, now() + interval '5 minutes')`,
        values: [atelierNordId, attachmentId, `${objectKey}/candidate`],
      },
      {
        sql: `insert into attachment_task_tombstones (organization_id, task_key)
          values ($1, 'CAD-482')`,
        values: [atelierNordId],
      },
      {
        sql: `insert into attachment_upload_claims
          (organization_id, actor_id, task_key, key_digest, fingerprint, key_id, nonce,
           ciphertext, auth_tag, expires_at)
          values ($1, $2, 'CAD-482', 'test-digest', 'test-fingerprint', 'test-key',
                  $3, $4, $5, now() + interval '1 day')`,
        values: [
          atelierNordId,
          camilleMartinId,
          Buffer.alloc(12),
          Buffer.from([1, 2, 3]),
          Buffer.alloc(16),
        ],
      },
      {
        sql: `insert into intake_attachments (organization_id, publication_id, id, status, decided_at)
          values ($1, $2, $3, 'released', now())`,
        values: [atelierNordId, publicationId, attachmentId],
      },
      {
        sql: `insert into intake_attachment_candidates
          (organization_id, publication_id, attachment_id, object_key, status, cleanup_after)
          values ($1, $2, $3, $4, 'fenced', now() + interval '5 minutes')`,
        values: [atelierNordId, publicationId, attachmentId, `intake/${attachmentId}`],
      },
      {
        sql: `insert into intake_attachment_upload_claims
          (organization_id, publication_id, attachment_id, fingerprint, expires_at)
          values ($1, $2, $3, 'test-fingerprint', now() + interval '1 day')`,
        values: [atelierNordId, publicationId, attachmentId],
      },
      {
        sql: `insert into storage_byte_entitlements (organization_id, version, limit_bytes)
          values ($1, 1, 3000000000)`,
        values: [atelierNordId],
      },
    ];

    await runWithOrganizationContext(memberOf(atelierNordId), () =>
      tenant.run(async (tx) => {
        for (const statement of statements) {
          await tx.client.query(statement.sql, [...statement.values]);
        }
      }),
    );

    for (const organizationId of [atelierNordId, otherOrganizationId]) {
      const counts = await runWithOrganizationContext(memberOf(organizationId), () =>
        tenant.run(async (tx) => {
          const result: number[] = [];
          for (const table of attachmentTables) {
            const count = await tx.client.query(`select count(*)::int as count from ${table}`);
            const rows = count.rows as readonly { readonly count: number }[];
            result.push(rows[0]?.count ?? -1);
          }
          return result;
        }),
      );
      expect(counts).toEqual(
        attachmentTables.map((table) =>
          organizationId === atelierNordId &&
          table !== 'attachment_organization_tombstones' &&
          table !== 'attachment_reconciliation_cursors' &&
          table !== 'storage_entitlement_reconciliation_cursors'
            ? 1
            : 0,
        ),
      );
    }

    for (const statement of statements) {
      await expect(
        runWithOrganizationContext(memberOf(otherOrganizationId), () =>
          tenant.run((tx) => tx.client.query(statement.sql, [...statement.values])),
        ),
      ).rejects.toMatchObject({ code: '42501' });
    }

    await runWithOrganizationContext(memberOf(atelierNordId), () =>
      tenant.run(async (tx) => {
        for (const table of attachmentTables) {
          await tx.client.query(`delete from ${table}`);
        }
      }),
    );
  });

  it('shares the receipt cleanup batch limit with intake and preserves unexpired receipts', async () => {
    const system: SystemTransactionRunner = service().get(SystemTransactionRunner);
    const purge = new DrizzleExpiredUploadReceipts(system);
    const publicationId = '019a7001-2b3c-7d4e-8f5a-6b7c8d9e0f12';
    await system.run(async (tx) => {
      await tx.client.query(
        `insert into attachment_upload_claims
          (organization_id, actor_id, task_key, key_digest, fingerprint, expires_at)
          values ($1, $2, 'CAD-483', 'receipt-cleanup-test', 'test', now() - interval '1 hour')`,
        [atelierNordId, camilleMartinId],
      );
      await tx.client.query(
        `insert into intake_attachment_upload_claims
          (organization_id, publication_id, attachment_id, fingerprint, expires_at)
          values ($1, $3, uuidv7(), 'receipt-cleanup-test', now() - interval '1 hour'),
                 ($2, $3, uuidv7(), 'receipt-cleanup-test', now() - interval '2 hours'),
                 ($2, $3, uuidv7(), 'receipt-cleanup-test', now() + interval '1 hour')`,
        [atelierNordId, otherOrganizationId, publicationId],
      );

      await expect(purge.deleteBatch(2)).resolves.toBe(2);
      await expect(purge.deleteBatch(2)).resolves.toBe(1);
      await expect(purge.deleteBatch(2)).resolves.toBe(0);
      const remaining = await tx.client.query(
        `delete from intake_attachment_upload_claims
          where publication_id = $1 and fingerprint = 'receipt-cleanup-test'
          returning organization_id`,
        [publicationId],
      );
      expect(remaining.rows).toEqual([{ organization_id: otherOrganizationId }]);
    });
  });

  it('persists the exact signed cutoff with its encrypted intake receipt and replays it', async () => {
    const tenant: TenantTransactionRunner = service().get(TenantTransactionRunner);
    const identity = {
      organizationId: atelierNordId,
      publicationId: '019a7001-2b3c-7d4e-8f5a-6b7c8d9e0f13',
      attachmentId: '019a7004-3b2c-7d4e-8f5a-6b7c8d9e0f83',
    };
    const reservedAt = new Date();
    const stagingObjectKey = 'intake/019a7006-7a8b-7c9d-8e0f-1a2b3c4d5d82';
    const signedExpiry = new Date(reservedAt.getTime() + 4 * 60_000);
    const allocation = IntakeAttachment.reserve({
      ...identity,
      id: identity.attachmentId,
      stagingObjectKey,
      fileName: 'sprint-14.png',
      contentType: 'image/png',
      sizeBytes: 42,
      reservedAt,
      expiresAt: new Date(reservedAt.getTime() + 30 * 60_000),
    });
    const capability = {
      id: identity.attachmentId,
      method: 'POST',
      url: 'https://files.example.test/intake',
      fields: { key: stagingObjectKey },
      expiresAt: signedExpiry.toISOString(),
    } as const;
    const receipts = new UploadReceiptCodec({
      activeKeyId: 'intake-test',
      keys: [{ id: 'intake-test', key: randomBytes(32).toString('base64url') }],
    });

    await runWithOrganizationContext(
      {
        organizationId: atelierNordId,
        actor: { type: 'system', id: null },
        role: null,
        scopes: [],
      },
      () =>
        tenant.run(async (scope) => {
          const store = new DrizzleIntakeAttachmentTransaction(
            scope,
            atelierNordId,
            () => Promise.reject(new Error('Unexpected verification event.')),
            () => Promise.reject(new Error('Unexpected file event.')),
            receipts,
          );
          expect(await store.lock(identity)).toBeNull();
          const lease = await store.beginSigning(allocation);
          if (lease.kind !== 'acquired') throw new Error('Expected the original signing lease.');
          await expect(store.completeSigning(identity, lease.claimId, capability)).resolves.toEqual(
            { kind: 'completed' },
          );
          const stored = await store.lock(identity);
          expect(stored?.snapshot.reservation?.uploadExpiresAt).toEqual(signedExpiry);
          await expect(store.beginSigning(allocation)).resolves.toEqual({
            kind: 'replay',
            capability,
          });

          const keys = [identity.organizationId, identity.publicationId, identity.attachmentId];
          await scope.client.query(
            'delete from intake_attachment_upload_claims where organization_id = $1 and publication_id = $2 and attachment_id = $3',
            keys,
          );
          await scope.client.query(
            'delete from intake_attachment_candidates where organization_id = $1 and publication_id = $2 and attachment_id = $3',
            keys,
          );
          await scope.client.query(
            'delete from intake_attachments where organization_id = $1 and publication_id = $2 and id = $3',
            keys,
          );
        }),
    );
  });

  it('scrubs terminal intake declarations and receipts while retaining the object ledger and claimed file', async () => {
    const tenant: TenantTransactionRunner = service().get(TenantTransactionRunner);
    const receiptCodec = new UploadReceiptCodec({
      activeKeyId: 'intake-test',
      keys: [{ id: 'intake-test', key: randomBytes(32).toString('base64url') }],
    });
    const abort = new Error('rollback intake privacy fixture');
    const scopeContext = {
      organizationId: atelierNordId,
      actor: { type: 'system' as const, id: null },
      role: null,
      scopes: [],
    };
    await expect(
      runWithOrganizationContext(scopeContext, () =>
        tenant.run(async (scope) => {
          for (const [index, decision] of ['released', 'claimed'].entries()) {
            const identity = {
              organizationId: atelierNordId,
              publicationId: '019a7001-2b3c-7d4e-8f5a-6b7c8d9e0f13',
              attachmentId: `019a7004-3b2c-7d4e-8f5a-6b7c8d9e0f9${String(index)}`,
            };
            const reservedAt = new Date();
            const staging = `intake/019a7006-7a8b-7c9d-8e0f-1a2b3c4d5e9${String(index)}`;
            const candidate = `org/${atelierNordId}/019a7006-7a8b-7c9d-8e0f-1a2b3c4d5d9${String(index)}`;
            const reserved = IntakeAttachment.reserve({
              ...identity,
              id: identity.attachmentId,
              stagingObjectKey: staging,
              fileName: 'applicant-private.png',
              contentType: 'image/png',
              sizeBytes: 42,
              reservedAt,
              expiresAt: new Date(reservedAt.getTime() + 1_800_000),
            });
            let files = 0;
            const store = () =>
              new DrizzleIntakeAttachmentTransaction(
                scope,
                atelierNordId,
                () => Promise.resolve(),
                () => {
                  files += 1;
                  return Promise.resolve();
                },
                receiptCodec,
              );
            const signing = store();
            await signing.lock(identity);
            expect((await signing.beginSigning(reserved)).kind).toBe('acquired');
            const verificationAt = new Date(reservedAt.getTime() + 1000);
            const verified = reserved.verify(
              candidate,
              { sizeBytes: 42, contentType: 'image/png', verifiedContentType: 'image/png' },
              verificationAt,
            );
            if (verified.event === null) throw new Error('Expected verified event.');
            await signing.registerCandidate(
              identity,
              candidate,
              reserved.snapshot.reservation?.expiresAt ?? reservedAt,
            );
            expect(
              await signing.electVerified(
                identity,
                verified.intakeAttachment,
                candidate,
                verified.event,
              ),
            ).toBe(true);
            const active = await signing.lock(identity);
            expect(active?.snapshot).toMatchObject({
              status: 'verified',
              candidateKey: candidate,
              reservation: { fileName: 'applicant-private.png' },
            });
            const terminal = store();
            if (decision === 'claimed') await terminal.lockTask(`CAD-${String(490 + index)}`);
            const current = await terminal.lock(identity);
            if (current === null) throw new Error('Expected reservation.');
            const change =
              decision === 'claimed'
                ? current.claim(`CAD-${String(490 + index)}`, false, verificationAt)
                : null;
            await terminal.saveDecision(
              identity,
              change?.intakeAttachment ?? current.release(verificationAt),
              change?.attachment ?? null,
              change?.event ?? null,
            );
            const keys = [identity.organizationId, identity.publicationId, identity.attachmentId];
            const stored = await scope.client.query(
              'select * from intake_attachments where organization_id=$1 and publication_id=$2 and id=$3',
              keys,
            );
            expect(stored.rows[0]).toMatchObject({
              status: decision,
              staging_object_key: null,
              file_name: null,
              content_type: null,
              size_bytes: null,
              reserved_at: null,
              expires_at: null,
              upload_expires_at: null,
              candidate_key: null,
              verified_at: null,
            });
            expect(
              (
                await scope.client.query(
                  'select * from intake_attachment_upload_claims where organization_id=$1 and publication_id=$2 and attachment_id=$3',
                  keys,
                )
              ).rows,
            ).toHaveLength(0);
            const ledger = await scope.client.query(
              'select object_key, status from intake_attachment_candidates where organization_id=$1 and publication_id=$2 and attachment_id=$3 order by object_key',
              keys,
            );
            expect(ledger.rows).toHaveLength(2);
            expect(ledger.rows).toContainEqual({
              object_key: candidate,
              status: decision === 'claimed' ? 'elected' : 'fenced',
            });
            const restored = await terminal.lock(identity);
            expect(restored?.snapshot).toMatchObject({
              status: decision,
              reservation: null,
              candidateKey: null,
              verifiedAt: null,
            });
            expect(
              restored?.claim(`CAD-${String(490 + index)}`, false, verificationAt).event,
            ).toBeNull();
            const attachment = await scope.client.query(
              'select file_name, elected_object_key from attachments where organization_id=$1 and id=$2',
              [atelierNordId, identity.attachmentId],
            );
            if (decision === 'claimed')
              expect(attachment.rows).toEqual([
                { file_name: 'applicant-private.png', elected_object_key: candidate },
              ]);
            else expect(attachment.rows).toHaveLength(0);
            expect(files).toBe(decision === 'claimed' ? 1 : 0);
          }
          throw abort;
        }),
      ),
    ).rejects.toBe(abort);
  });

  it('hides purged-task attachments from every reader before cleanup while retaining live tasks', async () => {
    const tenant: TenantTransactionRunner = service().get(TenantTransactionRunner);
    const reader = new DrizzleAttachmentReader(tenant);
    const liveKey = 'CAD-497';
    const purgedKey = 'CAD-498';
    const liveId = '019a7004-3b2c-7d4e-8f5a-6b7c8d9e0f71';
    const purgedId = '019a7004-3b2c-7d4e-8f5a-6b7c8d9e0f72';
    const asMember = <T>(work: () => Promise<T>): Promise<T> =>
      runWithOrganizationContext(memberOf(atelierNordId), work);

    try {
      await asMember(() =>
        tenant.run(async (scope) => {
          await scope.client.query(
            `insert into attachments
             (organization_id, id, task_key, author_user_id, object_key, staging_object_key,
              file_name, content_type, size_bytes, status, version, reserved_at, expires_at,
              uploaded_at, elected_object_key)
           select $1, id::uuid, task_key, $2, 'org/' || $1::uuid::text || '/' || id,
                  'org/' || $1::uuid::text || '/stage-' || id, 'sprint-14.pdf',
                  'application/pdf', bytes, 'ready', 1, '2026-11-20T08:00:00Z',
                  '2026-11-20T08:05:00Z', '2026-11-20T08:01:00Z',
                  'org/' || $1::uuid::text || '/winner-' || id
             from (values ($3::text, $4::text, 128), ($5::text, $6::text, 256))
                  as fixture(id, task_key, bytes)`,
            [atelierNordId, camilleMartinId, liveId, liveKey, purgedId, purgedKey],
          );
          await scope.client.query(
            `insert into attachment_task_tombstones (organization_id, task_key)
           values ($1, $2), ($1, $3)`,
            [atelierNordId, liveKey, purgedKey],
          );
        }),
      );
      await runWithOrganizationContext(memberOf(otherOrganizationId), () =>
        tenant.run((scope) =>
          scope.client.query(
            `insert into attachment_task_tombstones
             (organization_id, task_key, purged_at, purge_actor_type, purge_actor_id)
           values ($1, $2, now(), 'user', $3)`,
            [otherOrganizationId, liveKey, camilleMartinId],
          ),
        ),
      );

      await expect(
        asMember(() => reader.findReady(atelierNordId, purgedKey, purgedId)),
      ).resolves.toMatchObject({ attachment: { id: purgedId } });
      await asMember(() =>
        tenant.run((scope) =>
          scope.client.query(
            `update attachment_task_tombstones
           set purged_at = now(), purge_actor_type = 'user', purge_actor_id = $3,
               cleanup_pending = true
         where organization_id = $1 and task_key = $2`,
            [atelierNordId, purgedKey, camilleMartinId],
          ),
        ),
      );

      await expect(
        asMember(() => reader.findReady(atelierNordId, purgedKey, purgedId)),
      ).resolves.toBeNull();
      await expect(
        asMember(() => reader.findReady(atelierNordId, liveKey, liveId)),
      ).resolves.toMatchObject({ attachment: { id: liveId } });
      await expect(
        asMember(() =>
          reader.listTask({
            organizationId: atelierNordId,
            taskKey: purgedKey,
            cursor: null,
            limit: 10,
          }),
        ),
      ).resolves.toEqual({ items: [], nextCursor: null });
      await expect(
        asMember(() =>
          reader.listTask({
            organizationId: atelierNordId,
            taskKey: liveKey,
            cursor: null,
            limit: 10,
          }),
        ),
      ).resolves.toMatchObject({ items: [{ id: liveId }], nextCursor: null });
      await expect(
        asMember(() =>
          reader.listLargest({
            organizationId: atelierNordId,
            cursor: null,
            limit: 10,
          }),
        ),
      ).resolves.toMatchObject({ items: [{ id: liveId }], nextCursor: null });
    } finally {
      await asMember(() =>
        tenant.run(async (scope) => {
          await scope.client.query(
            'delete from attachments where organization_id = $1 and id in ($2, $3)',
            [atelierNordId, liveId, purgedId],
          );
          await scope.client.query(
            'delete from attachment_task_tombstones where organization_id = $1 and task_key in ($2, $3)',
            [atelierNordId, liveKey, purgedKey],
          );
        }),
      );
      await runWithOrganizationContext(memberOf(otherOrganizationId), () =>
        tenant.run((scope) =>
          scope.client.query(
            'delete from attachment_task_tombstones where organization_id = $1 and task_key = $2',
            [otherOrganizationId, liveKey],
          ),
        ),
      );
    }
  });

  it('purges attachments in bounded transactions and rolls back their outbox facts together', async () => {
    const tenant: TenantTransactionRunner = service().get(TenantTransactionRunner);
    const taskKey = 'CAD-491';
    const cutoff = new Date('2026-11-20T12:00:00.000Z');
    const runtime = { now: (): Date => cutoff, newId: (): Promise<string> => Promise.resolve('') };
    const actor = { type: 'user' as const, id: camilleMartinId };

    await runWithOrganizationContext(memberOf(atelierNordId), () =>
      tenant.run(async (scope) => {
        await scope.client.query(
          `insert into attachment_task_tombstones
             (organization_id, task_key, purged_at, purge_actor_type, purge_actor_id, cleanup_pending)
           values ($1, $2, $3, 'user', $4, true)`,
          [atelierNordId, taskKey, cutoff, camilleMartinId],
        );
        await scope.client.query(
          `with fixture as (
             select ('019a7004-3b2c-7d4e-8f5a-' || lpad(to_hex(n), 12, '0'))::uuid as id,
                    uuidv7() as staging_id, n
             from generate_series(1, 502) as n
           )
           insert into attachments
             (organization_id, id, task_key, author_user_id, object_key, staging_object_key,
              file_name, content_type, size_bytes, status, version, reserved_at, expires_at,
              uploaded_at, elected_object_key)
           select $1::uuid, id, $2, $3, 'org/' || $1::uuid::text || '/' || id,
                  'org/' || $1::uuid::text || '/' || staging_id, 'sprint-14.pdf', 'application/pdf', 128,
                  case when n <= 2 then 'ready' else 'pending' end,
                  case when n <= 2 then 1 else 0 end,
                  '2026-11-08T08:00:00Z', '2026-11-08T08:05:00Z',
                  case when n <= 2 then '2026-11-08T08:01:00Z'::timestamptz else null end,
                  case when n <= 2 then 'org/' || $1::uuid::text || '/winner-' || id else null end
           from fixture`,
          [atelierNordId, taskKey, camilleMartinId],
        );
        await scope.client.query(
          `insert into attachment_candidates
             (organization_id, attachment_id, object_key, status, cleanup_after)
           select organization_id, id, elected_object_key, 'elected', $3
             from attachments where organization_id = $1 and task_key = $2 and status = 'ready'`,
          [atelierNordId, taskKey, cutoff],
        );
      }),
    );

    const discovery = new DrizzleAttachmentCleanupDiscovery(service().get(SystemTransactionRunner));
    const pending = { organizationId: atelierNordId, taskKey };
    await expect(discovery.listPurgedTasks(null)).resolves.toEqual([pending]);
    await expect(discovery.listPurgedTasks(pending)).resolves.toEqual([]);

    let failAfterFact = true;
    const work = new DrizzleAttachmentCleanupUnitOfWork(tenant, async (scope, fact, factActor) => {
      await scope.client.query(
        `insert into outbox_events (id, event_name, subject, stream, organization_id, payload, status)
         values ($1, $2, 'evt.file.deleted.v1', 'EVENTS', $3, $4, 'sent')`,
        [randomUUID(), fact.type, fact.organizationId, JSON.stringify({ fact, actor: factActor })],
      );
      if (failAfterFact) throw new Error('Abort the purge batch');
    });
    const purge = new CleanPurgedTask(work, runtime);
    const execute = (): ReturnType<CleanPurgedTask['execute']> =>
      runWithOrganizationContext(memberOf(atelierNordId), () =>
        purge.execute({ organizationId: atelierNordId, taskKey }),
      );

    await expect(execute()).rejects.toThrow('Abort the purge batch');
    const read = (): Promise<{ readonly deleted: number; readonly facts: number }> =>
      runWithOrganizationContext(memberOf(atelierNordId), () =>
        tenant.run(async (scope) => {
          const result = await scope.client.query(
            `select
               (select count(*)::int from attachments where organization_id = $1 and task_key = $2 and status = 'deleted') as deleted,
               (select count(*)::int from outbox_events where organization_id = $1 and payload->'fact'->>'taskKey' = $2) as facts`,
            [atelierNordId, taskKey],
          );
          const row = (result.rows as readonly { deleted: number; facts: number }[])[0];
          if (row === undefined) throw new Error('Missing purge counts');
          return row;
        }),
      );
    expect(await read()).toEqual({ deleted: 0, facts: 0 });
    failAfterFact = false;
    expect(await execute()).toEqual({ processed: 500, more: true });
    expect(await execute()).toEqual({ processed: 2, more: false });
    expect(await execute()).toEqual({ processed: 0, more: false });
    expect(await read()).toEqual({ deleted: 502, facts: 2 });
    await expect(discovery.listPurgedTasks(null)).resolves.toEqual([]);

    await runWithOrganizationContext(memberOf(atelierNordId), () =>
      tenant.run(async (scope) => {
        const facts = await scope.client.query(
          `select payload->'actor' as actor from outbox_events
            where organization_id = $1 and payload->'fact'->>'taskKey' = $2`,
          [atelierNordId, taskKey],
        );
        expect((facts.rows as readonly { actor: unknown }[]).map((row) => row.actor)).toEqual([
          actor,
          actor,
        ]);
        await scope.client.query(
          'delete from attachment_candidates where organization_id = $1 and attachment_id in (select id from attachments where organization_id = $1 and task_key = $2)',
          [atelierNordId, taskKey],
        );
        await scope.client.query(
          'delete from attachments where organization_id = $1 and task_key = $2',
          [atelierNordId, taskKey],
        );
        await scope.client.query(
          'delete from attachment_task_tombstones where organization_id = $1 and task_key = $2',
          [atelierNordId, taskKey],
        );
        await scope.client.query(
          "delete from outbox_events where organization_id = $1 and payload->'fact'->>'taskKey' = $2",
          [atelierNordId, taskKey],
        );
      }),
    );
  });

  it('confirms object erasure across bounded pages and retries only current fences', async () => {
    const tenant: TenantTransactionRunner = service().get(TenantTransactionRunner);
    const taskKey = 'CAD-492';
    const cutoff = new Date('2026-11-20T12:00:00.000Z');
    const attachmentId = '019a7004-3b2c-7d4e-8f5a-6b7c8d9e0f21';
    const stagingId = '019a7004-3b2c-7d4e-8f5a-6b7c8d9e0f22';
    const electedKey = `org/${atelierNordId}/winner`;
    for (const organizationId of [atelierNordId, otherOrganizationId]) {
      await runWithOrganizationContext(memberOf(organizationId), () =>
        tenant.run(async (scope) => {
          await scope.client.query(
            `insert into attachments
               (organization_id, id, task_key, author_user_id, object_key, staging_object_key,
                file_name, content_type, size_bytes, status, version, reserved_at, expires_at,
                uploaded_at, elected_object_key)
             values ($1::uuid, $2::uuid, $3, $4, 'org/' || $1::uuid::text || '/' || $2::uuid::text,
                     'org/' || $1::uuid::text || '/' || $5::uuid::text, 'sprint-14.pdf', 'application/pdf', 128,
                     'ready', 1, '2026-11-08T08:00:00Z', '2026-11-08T08:05:00Z',
                     '2026-11-08T08:01:00Z', $6)`,
            [
              organizationId,
              attachmentId,
              taskKey,
              camilleMartinId,
              stagingId,
              `org/${organizationId}/winner`,
            ],
          );
          await scope.client.query(
            `insert into attachment_candidates
               (organization_id, attachment_id, object_key, status, cleanup_after)
             select $1::uuid, $2::uuid, 'org/' || $1::uuid::text || '/candidate-' || lpad(n::text, 4, '0'), 'active', $3
               from generate_series(1, 501) as n`,
            [organizationId, attachmentId, cutoff],
          );
          if (organizationId === atelierNordId) {
            await scope.client.query(
              `insert into attachment_candidates
                 (organization_id, attachment_id, object_key, status, cleanup_after)
               values ($1, $2, $3, 'elected', $4)`,
              [organizationId, attachmentId, electedKey, cutoff],
            );
          }
        }),
      );
    }

    const discovery = new DrizzleAttachmentCleanupDiscovery(service().get(SystemTransactionRunner));
    await expect(
      discovery.listDueObjectOrganizations(new Date(cutoff.getTime() - 1), null),
    ).resolves.toEqual([]);
    await expect(discovery.listDueObjectOrganizations(cutoff, null)).resolves.toEqual([
      otherOrganizationId,
      atelierNordId,
    ]);
    await expect(
      discovery.listDueObjectOrganizations(cutoff, otherOrganizationId),
    ).resolves.toEqual([atelierNordId]);
    await expect(discovery.listDueObjectOrganizations(cutoff, atelierNordId)).resolves.toEqual([]);

    const removed: string[] = [];
    const failedKey = `org/${atelierNordId}/candidate-0001`;
    const generations = new Map<string, number>();
    const work = new DrizzleAttachmentCleanupUnitOfWork(tenant, () => Promise.resolve());
    const clean = new CleanAttachmentObjects(work, {
      deleteObject: async (objectKey: string): Promise<void> => {
        const candidate = await runWithOrganizationContext(memberOf(atelierNordId), () =>
          tenant.run(async (scope) => {
            const result = await scope.db.execute<{
              status: string;
              cleanup_generation: number;
            }>(sql`
              select status, cleanup_generation from attachment_candidates
              where organization_id = ${atelierNordId} and object_key = ${objectKey}
            `);
            return result.rows[0];
          }),
        );
        if (candidate === undefined) throw new Error('Missing erasure fence.');
        expect(candidate.status).toBe('fenced');
        const firstAttempt = !generations.has(objectKey);
        generations.set(objectKey, candidate.cleanup_generation);
        if (objectKey === failedKey && firstAttempt) throw new Error('Temporary storage failure.');
        removed.push(objectKey);
      },
    });
    const run = (
      after: { readonly cleanupAfter: Date; readonly objectKey: string } | null,
      dueAt = cutoff,
    ): ReturnType<CleanAttachmentObjects['execute']> =>
      runWithOrganizationContext(memberOf(atelierNordId), () =>
        clean.execute({
          organizationId: atelierNordId,
          cutoff: dueAt,
          after,
          signal: AbortSignal.timeout(30_000),
        }),
      );
    const first = await run(null);
    expect(first.processed).toBe(49);
    expect(first.failed).toBe(1);
    expect(first.next).not.toBeNull();
    let next = first.next;
    for (let page = 0; next !== null && page < 10; page += 1) {
      const result = await run(next);
      expect(result.failed).toBe(0);
      next = result.next;
    }
    expect(next).toBeNull();
    expect(removed).toHaveLength(500);
    expect(removed).not.toContain(electedKey);
    expect(removed.every((key) => key.startsWith(`org/${atelierNordId}/`))).toBe(true);
    expect(await run(null)).toEqual({ processed: 0, failed: 0, next: null });

    const retryEpochMilliseconds = await runWithOrganizationContext(memberOf(atelierNordId), () =>
      tenant.run(async (scope) => {
        const statuses = await scope.db.execute<{ status: string; count: number }>(sql`
          select status, count(*)::int from attachment_candidates
          where organization_id = ${atelierNordId} and attachment_id = ${attachmentId}
          group by status order by status
        `);
        expect(statuses.rows).toEqual([
          { status: 'cleaned', count: 500 },
          { status: 'elected', count: 1 },
          { status: 'fenced', count: 1 },
        ]);
        const rows = await scope.db.execute<{ retryEpochMilliseconds: number }>(sql`
          select (extract(epoch from cleanup_after) * 1000)::double precision as "retryEpochMilliseconds"
          from attachment_candidates
          where organization_id = ${atelierNordId} and object_key = ${failedKey}
        `);
        return rows.rows[0]?.retryEpochMilliseconds;
      }),
    );
    if (retryEpochMilliseconds === undefined) throw new Error('Missing erasure retry.');
    const retryAt = new Date(retryEpochMilliseconds);
    expect(retryAt.getTime()).toBeGreaterThan(cutoff.getTime());
    expect(await run(null, retryAt)).toEqual({ processed: 1, failed: 0, next: null });
    expect(removed.at(-1)).toBe(failedKey);
    await expect(discovery.listDueObjectOrganizations(retryAt, null)).resolves.toEqual([
      otherOrganizationId,
    ]);

    // A reconciliation page requeues a key it observed after the first erasure completed.
    const reactivatedKey = removed[0];
    const staleGeneration =
      reactivatedKey === undefined ? undefined : generations.get(reactivatedKey);
    if (reactivatedKey === undefined || staleGeneration === undefined)
      throw new Error('Missing an earlier erasure.');
    await runWithOrganizationContext(memberOf(atelierNordId), () =>
      tenant.run(async (scope) => {
        await scope.client.query(
          `update attachment_candidates set status = 'fenced', cleanup_after = $3,
             cleanup_generation = cleanup_generation + 1
           where organization_id = $1 and object_key = $2 and status = 'cleaned'`,
          [atelierNordId, reactivatedKey, retryAt],
        );
      }),
    );
    await expect(
      runWithOrganizationContext(memberOf(atelierNordId), () =>
        work.run(atelierNordId, (store) =>
          store.settleObjectErasures([
            { objectKey: reactivatedKey, generation: staleGeneration, erased: true },
          ]),
        ),
      ),
    ).resolves.toBe(0);
    expect(await run(null, retryAt)).toEqual({ processed: 1, failed: 0, next: null });
    expect(removed.at(-1)).toBe(reactivatedKey);
    await runWithOrganizationContext(memberOf(otherOrganizationId), () =>
      tenant.run(async (scope) => {
        const result = await scope.client.query(
          `select count(*)::int as count from attachment_candidates
           where organization_id = $1 and status = 'active'`,
          [otherOrganizationId],
        );
        expect(result.rows).toEqual([{ count: 501 }]);
      }),
    );

    for (const organizationId of [atelierNordId, otherOrganizationId]) {
      await runWithOrganizationContext(memberOf(organizationId), () =>
        tenant.run(async (scope) => {
          await scope.client.query(
            'delete from attachment_candidates where organization_id = $1 and attachment_id = $2',
            [organizationId, attachmentId],
          );
          await scope.client.query(
            'delete from attachments where organization_id = $1 and id = $2',
            [organizationId, attachmentId],
          );
          await scope.client.query(
            'delete from attachment_task_tombstones where organization_id = $1 and task_key = $2',
            [organizationId, taskKey],
          );
        }),
      );
    }
  });

  it('discards an expired staged reservation before erasing its object', async () => {
    const tenant: TenantTransactionRunner = service().get(TenantTransactionRunner);
    const taskKey = 'CAD-494';
    const cutoff = new Date('2026-11-20T12:00:00.000Z');
    const ids = [
      {
        attachmentId: '019a7004-3b2c-7d4e-8f5a-6b7c8d9e0f41',
        stagingId: '019a7004-3b2c-7d4e-8f5a-6b7c8d9e0f42',
        expiresAt: cutoff,
      },
      {
        attachmentId: '019a7004-3b2c-7d4e-8f5a-6b7c8d9e0f43',
        stagingId: '019a7004-3b2c-7d4e-8f5a-6b7c8d9e0f44',
        expiresAt: new Date(cutoff.getTime() + 1),
      },
    ];
    await runWithOrganizationContext(memberOf(atelierNordId), () =>
      tenant.run(async (scope) => {
        for (const { attachmentId, stagingId, expiresAt } of ids) {
          const stagingKey = `org/${atelierNordId}/${stagingId}`;
          await scope.client.query(
            `insert into attachments
               (organization_id, id, task_key, author_user_id, object_key, staging_object_key,
                file_name, content_type, size_bytes, status, version, reserved_at, expires_at)
             values ($1, $2, $3, $4, $5, $6, 'sprint-14.pdf', 'application/pdf', 128,
                     'pending', 0, '2026-11-20T11:55:00.000Z', $7)`,
            [
              atelierNordId,
              attachmentId,
              taskKey,
              camilleMartinId,
              `org/${atelierNordId}/${attachmentId}`,
              stagingKey,
              expiresAt,
            ],
          );
          await scope.client.query(
            `insert into attachment_candidates
               (organization_id, attachment_id, object_key, status, cleanup_after)
             values ($1, $2, $3, 'staging', $4)`,
            [atelierNordId, attachmentId, stagingKey, expiresAt],
          );
        }
      }),
    );

    const writeFact = vi.fn(() => Promise.resolve());
    const deleteObject = vi.fn(async (key: string) => {
      const snapshots = await tenant.run(async ({ db }) =>
        db.execute<{ status: string; version: number; atCutoff: boolean }>(sql`
          select status, version, deleted_at = ${cutoff.toISOString()}::timestamptz as "atCutoff"
          from attachments where organization_id = ${atelierNordId} and task_key = ${taskKey}
          order by id
        `),
      );
      expect(snapshots.rows).toEqual([
        { status: 'deleted', version: 1, atCutoff: true },
        { status: 'pending', version: 0, atCutoff: null },
      ]);
      expect(key).toBe(`org/${atelierNordId}/019a7004-3b2c-7d4e-8f5a-6b7c8d9e0f42`);
    });
    const cleaner = new CleanAttachmentObjects(
      new DrizzleAttachmentCleanupUnitOfWork(tenant, writeFact),
      { deleteObject },
    );
    await expect(
      runWithOrganizationContext(memberOf(atelierNordId), () =>
        cleaner.execute({
          organizationId: atelierNordId,
          cutoff,
          after: null,
          signal: AbortSignal.timeout(10_000),
        }),
      ),
    ).resolves.toEqual({ processed: 1, failed: 0, next: null });
    expect(deleteObject).toHaveBeenCalledTimes(1);
    expect(writeFact).not.toHaveBeenCalled();

    await runWithOrganizationContext(memberOf(atelierNordId), () =>
      tenant.run(async (scope) => {
        await scope.client.query(
          `delete from attachment_candidates where organization_id = $1
             and attachment_id in (select id from attachments where organization_id = $1 and task_key = $2)`,
          [atelierNordId, taskKey],
        );
        await scope.client.query(
          'delete from attachments where organization_id = $1 and task_key = $2',
          [atelierNordId, taskKey],
        );
        await scope.client.query(
          'delete from attachment_task_tombstones where organization_id = $1 and task_key = $2',
          [atelierNordId, taskKey],
        );
      }),
    );
  });

  it('keeps a candidate elected while cleanup waits on the task lock', async () => {
    const tenant: TenantTransactionRunner = service().get(TenantTransactionRunner);
    const attachmentId = '019a7004-3b2c-7d4e-8f5a-6b7c8d9e0f31';
    const stagingId = '019a7004-3b2c-7d4e-8f5a-6b7c8d9e0f32';
    const objectKey = `org/${atelierNordId}/${attachmentId}`;
    const candidateKey = `org/${atelierNordId}/candidate-race`;
    const cutoff = new Date('2026-11-20T12:00:00.000Z');
    const taskKey = 'CAD-493';
    await runWithOrganizationContext(memberOf(atelierNordId), () =>
      tenant.run(async (scope) => {
        await scope.client.query(
          `insert into attachment_task_tombstones (organization_id, task_key) values ($1, $2)`,
          [atelierNordId, taskKey],
        );
        await scope.client.query(
          `insert into attachments
             (organization_id, id, task_key, author_user_id, object_key, staging_object_key,
              file_name, content_type, size_bytes, status, version, reserved_at, expires_at)
           values ($1, $2, $3, $4, $5, $6, 'sprint-14.pdf', 'application/pdf', 128,
                   'pending', 0, '2026-11-08T08:00:00Z', '2026-11-08T08:05:00Z')`,
          [
            atelierNordId,
            attachmentId,
            taskKey,
            camilleMartinId,
            objectKey,
            `org/${atelierNordId}/${stagingId}`,
          ],
        );
        await scope.client.query(
          `insert into attachment_candidates
             (organization_id, attachment_id, object_key, status, cleanup_after)
           values ($1, $2, $3, 'active', $4)`,
          [atelierNordId, attachmentId, candidateKey, cutoff],
        );
      }),
    );

    let unlock: () => void = () => undefined;
    let locked: () => void = () => undefined;
    const lockHeld = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const released = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    const election = runWithOrganizationContext(memberOf(atelierNordId), () =>
      tenant.run(async (scope) => {
        await scope.client.query(
          'select task_key from attachment_task_tombstones where organization_id = $1 and task_key = $2 for update',
          [atelierNordId, taskKey],
        );
        await scope.client.query(
          `update attachments set status = 'ready', version = 1,
             uploaded_at = '2026-11-08T08:01:00Z', elected_object_key = $3
           where organization_id = $1 and id = $2`,
          [atelierNordId, attachmentId, candidateKey],
        );
        await scope.client.query(
          `update attachment_candidates set status = 'elected'
           where organization_id = $1 and object_key = $2`,
          [atelierNordId, candidateKey],
        );
        locked();
        await released;
      }),
    );
    await lockHeld;
    const removed: string[] = [];
    const cleaner = new CleanAttachmentObjects(
      new DrizzleAttachmentCleanupUnitOfWork(tenant, () => Promise.resolve()),
      {
        deleteObject: (key: string): Promise<void> => {
          removed.push(key);
          return Promise.resolve();
        },
      },
    );
    const cleanup = runWithOrganizationContext(memberOf(atelierNordId), () =>
      cleaner.execute({
        organizationId: atelierNordId,
        cutoff,
        after: null,
        signal: AbortSignal.timeout(10_000),
      }),
    );
    void cleanup.catch(() => undefined);
    try {
      await vi.waitFor(
        async () => {
          const waiting = await migrator.query<{ count: number }>(
            'select count(*)::int as count from pg_locks where not granted',
          );
          expect(waiting.rows[0]?.count).toBeGreaterThan(0);
        },
        { timeout: 1_000, interval: 10 },
      );
    } finally {
      unlock();
    }
    await election;
    expect(await cleanup).toEqual({ processed: 0, failed: 0, next: null });
    expect(removed).toEqual([]);
    await runWithOrganizationContext(memberOf(atelierNordId), () =>
      tenant.run(async (scope) => {
        const rows = await scope.client.query(
          'select status from attachment_candidates where organization_id = $1 and object_key = $2',
          [atelierNordId, candidateKey],
        );
        expect(rows.rows).toEqual([{ status: 'elected' }]);
        await scope.client.query(
          'delete from attachment_candidates where organization_id = $1 and attachment_id = $2',
          [atelierNordId, attachmentId],
        );
        await scope.client.query('delete from attachments where organization_id = $1 and id = $2', [
          atelierNordId,
          attachmentId,
        ]);
        await scope.client.query(
          'delete from attachment_task_tombstones where organization_id = $1 and task_key = $2',
          [atelierNordId, taskKey],
        );
      }),
    );
  });

  it('locks only the elected object of a ready attachment in the verified tenant', async () => {
    const tenant: TenantTransactionRunner = service().get(TenantTransactionRunner);
    const attachmentId = '019a7004-3b2c-7d4e-8f5a-6b7c8d9e0f15';
    const stagingId = '019a7004-3b2c-7d4e-8f5a-6b7c8d9e0f16';
    const objectKey = `org/${atelierNordId}/${attachmentId}`;
    const stagingKey = `org/${atelierNordId}/${stagingId}`;
    const electedKey = `org/${atelierNordId}/elected-fixture`;
    await runWithOrganizationContext(memberOf(atelierNordId), () =>
      tenant.run(async (scope) => {
        await scope.client.query(
          `insert into attachments
            (organization_id, id, task_key, author_user_id, object_key, staging_object_key,
             file_name, content_type, size_bytes, status, version, reserved_at, expires_at,
             uploaded_at, elected_object_key)
           values ($1, $2, 'CAD-483', $3, $4, $5, 'sprint-14.pdf', 'application/pdf', 128,
                   'ready', 1, '2026-11-08T08:00:00Z', '2026-11-08T08:05:00Z',
                   '2026-11-08T08:01:00Z', $6)`,
          [atelierNordId, attachmentId, camilleMartinId, objectKey, stagingKey, electedKey],
        );
        const store = new DrizzleAttachmentTransaction(
          scope,
          atelierNordId,
          () => Promise.resolve(),
          undefined,
        );
        expect(await store.lockTask('CAD-483')).toBe(false);
        expect(
          (await store.lockAttachment('CAD-483', attachmentId, electedKey))?.snapshot.status,
        ).toBe('ready');
        expect(
          await store.lockAttachment('CAD-483', attachmentId, `${electedKey}-other`),
        ).toBeNull();
        expect(await store.lockAttachment('CAD-484', attachmentId, electedKey)).toBeNull();
      }),
    );
    await runWithOrganizationContext(memberOf(otherOrganizationId), () =>
      tenant.run(async (scope) => {
        const store = new DrizzleAttachmentTransaction(
          scope,
          otherOrganizationId,
          () => Promise.resolve(),
          undefined,
        );
        expect(await store.lockAttachment('CAD-483', attachmentId, electedKey)).toBeNull();
      }),
    );
    await runWithOrganizationContext(memberOf(atelierNordId), () =>
      tenant.run(async (scope) => {
        await scope.client.query('delete from attachments where organization_id = $1 and id = $2', [
          atelierNordId,
          attachmentId,
        ]);
        await scope.client.query(
          'delete from attachment_task_tombstones where organization_id = $1 and task_key = $2',
          [atelierNordId, 'CAD-483'],
        );
      }),
    );
  });

  it('fences a late signer after lease takeover and replays only the encrypted winner', async () => {
    const tenant: TenantTransactionRunner = service().get(TenantTransactionRunner);
    const taskKey = 'CAD-723';
    const key = 'upload-claim-takeover-fixture';
    const keyDigest = createHash('sha256').update(key).digest('hex');
    const matchingClaim = sql`organization_id = ${atelierNordId} and actor_id = ${camilleMartinId}
      and task_key = ${taskKey} and key_digest = ${keyDigest}`;
    const issuer = new EventEmitter();
    const started = once(issuer, 'started');
    const continueSigning = once(issuer, 'continue');
    const signUpload = vi.fn<AttachmentObjectStore['signUpload']>();
    signUpload.mockImplementation(async ({ attachmentId, expiresAt }) => {
      if (signUpload.mock.calls.length === 1) {
        issuer.emit('started');
        await continueSigning;
      }
      return {
        id: attachmentId,
        method: 'POST',
        url: 'https://files.example.test/claim-takeover',
        fields: { policy: `signed-fixture-${attachmentId}` },
        expiresAt: new Date(expiresAt.getTime() - 1000).toISOString(),
      };
    });
    const receipts = new UploadReceiptCodec({
      activeKeyId: 'claim-test',
      keys: [{ id: 'claim-test', key: randomBytes(32).toString('base64url') }],
    });
    const upload = new StartAttachmentUpload(
      {
        run: (organizationId, work) =>
          tenant.run((scope) =>
            work(
              new DrizzleAttachmentTransaction(
                scope,
                organizationId,
                () => Promise.resolve(),
                receipts,
              ),
            ),
          ),
      },
      { signUpload, copyAndVerify: vi.fn(), signDownload: vi.fn(), retainCandidate: vi.fn() },
      new PostgresAttachmentRuntime(tenant),
      { lookup: () => 'image/png' },
    );
    const startUpload = (fingerprint: string) =>
      runWithOrganizationContext(memberOf(atelierNordId), () =>
        upload.execute({
          organizationId: atelierNordId,
          actorId: camilleMartinId,
          taskKey,
          fileName: 'sprint-14.png',
          contentType: 'image/png',
          sizeBytes: 128,
          idempotencyKey: key,
          fingerprint,
        }),
      );
    const fingerprint = 'a'.repeat(64);
    const initial = startUpload(fingerprint);

    try {
      await Promise.race([
        started,
        initial.then(() => {
          throw new Error('Reservation completed before its signer was released.');
        }),
      ]);
      await expect(startUpload(fingerprint)).rejects.toMatchObject({
        reason: 'request-in-progress',
      });
      await expect(startUpload('b'.repeat(64))).rejects.toMatchObject({
        reason: 'idempotency-key-reused',
      });
      expect(signUpload).toHaveBeenCalledTimes(1);

      const expired = await runWithOrganizationContext(memberOf(atelierNordId), () =>
        tenant.run(({ db }) =>
          db.execute<{ claim_id: string; key_id: string | null }>(sql`
            update attachment_upload_claims
               set expires_at = statement_timestamp() - interval '1 second'
             where ${matchingClaim}
            returning claim_id, key_id
          `),
        ),
      );
      expect(expired.rows).toHaveLength(1);
      expect(expired.rows[0]?.key_id).toBeNull();
      expect(typeof expired.rows[0]?.claim_id).toBe('string');

      const winner = await startUpload(fingerprint);
      expect(winner.replayed).toBe(false);
      issuer.emit('continue');
      await expect(initial).resolves.toEqual({ capability: winner.capability, replayed: true });
      await expect(startUpload(fingerprint)).resolves.toEqual({
        capability: winner.capability,
        replayed: true,
      });
      expect(signUpload).toHaveBeenCalledTimes(2);

      await runWithOrganizationContext(memberOf(atelierNordId), () =>
        tenant.run(async ({ db }) => {
          const receipt = await db.execute<{
            claim_id: string;
            key_id: string;
            nonce_size: number;
            tag_size: number;
            ciphertext: Buffer;
            expires_within_day: boolean;
          }>(sql`
             select claim_id, key_id, octet_length(nonce) as nonce_size,
                    octet_length(auth_tag) as tag_size, ciphertext,
                    expires_at between statement_timestamp() + interval '23 hours'
                                   and statement_timestamp() + interval '24 hours' as expires_within_day
               from attachment_upload_claims
              where ${matchingClaim}
          `);
          expect(receipt.rows).toHaveLength(1);
          const [winnerReceipt] = receipt.rows;
          expect(winnerReceipt).toMatchObject({
            key_id: 'claim-test',
            nonce_size: 12,
            tag_size: 16,
            expires_within_day: true,
          });
          expect(winnerReceipt?.claim_id).not.toBe(expired.rows[0]?.claim_id);
          expect(winnerReceipt?.ciphertext.includes(winner.capability.url)).toBe(false);
          const signedExpiry = winner.capability.expiresAt;
          const reserved = await db.execute<{
            id: string;
            exact_expiry: boolean;
            exact_cleanup: boolean;
          }>(sql`
             select a.id, a.expires_at = ${signedExpiry}::timestamptz as exact_expiry,
                    candidate.cleanup_after = ${signedExpiry}::timestamptz as exact_cleanup
               from attachments a
               join attachment_candidates candidate
                 on candidate.organization_id = a.organization_id and candidate.attachment_id = a.id
              where a.organization_id = ${atelierNordId} and a.task_key = ${taskKey}
          `);
          expect(reserved.rows).toEqual([
            { id: winner.capability.id, exact_expiry: true, exact_cleanup: true },
          ]);
        }),
      );
    } finally {
      issuer.emit('continue');
      await initial.catch(() => undefined);
    }
  });

  it('stores upload replay claims as encrypted fields with bounded nonce and tag lengths', async () => {
    const columns = await migrator.query<{ column_name: string; data_type: string }>(
      `select column_name, data_type
         from information_schema.columns
        where table_schema = 'public' and table_name = 'attachment_upload_claims'
        order by ordinal_position`,
    );
    expect(columns.rows).toEqual([
      { column_name: 'organization_id', data_type: 'uuid' },
      { column_name: 'actor_id', data_type: 'uuid' },
      { column_name: 'task_key', data_type: 'text' },
      { column_name: 'key_digest', data_type: 'text' },
      { column_name: 'fingerprint', data_type: 'text' },
      { column_name: 'claim_id', data_type: 'uuid' },
      { column_name: 'key_id', data_type: 'text' },
      { column_name: 'nonce', data_type: 'bytea' },
      { column_name: 'ciphertext', data_type: 'bytea' },
      { column_name: 'auth_tag', data_type: 'bytea' },
      { column_name: 'expires_at', data_type: 'timestamp with time zone' },
    ]);
    const indexes = await migrator.query<{ indexname: string; indexdef: string }>(
      `select indexname, indexdef from pg_indexes
        where schemaname = 'public' and tablename = 'attachment_upload_claims'
        order by indexname`,
    );
    expect(
      indexes.rows.find(({ indexname }) => indexname === 'attachment_upload_claims_expiry_index')
        ?.indexdef,
    ).toContain('(expires_at, organization_id, actor_id, task_key, key_digest)');

    const tenant = service().get(TenantTransactionRunner);
    for (const [nonceLength, tagLength] of [
      [11, 16],
      [12, 15],
    ] as const) {
      await expect(
        runWithOrganizationContext(memberOf(atelierNordId), () =>
          tenant.run((tx) =>
            tx.client.query(
              `insert into attachment_upload_claims
                (organization_id, actor_id, task_key, key_digest, fingerprint, key_id, nonce,
                 ciphertext, auth_tag, expires_at)
               values ($1, $2, 'CAD-482', 'test-digest', 'test-fingerprint', 'test-key',
                       $3, $4, $5, now() + interval '1 day')`,
              [
                atelierNordId,
                camilleMartinId,
                Buffer.alloc(nonceLength),
                Buffer.from([1, 2, 3]),
                Buffer.alloc(tagLength),
              ],
            ),
          ),
        ),
      ).rejects.toMatchObject({ code: '23514' });
    }
  });

  describe('import sources', () => {
    // An organization of its own, whose attachment usage no other scenario changes.
    const importOrganizationId = '019a7010-4b5c-7d6e-8f7a-9b0c1d2e3f01';
    const deletedOrganizationId = '019a7010-4b5c-7d6e-8f7a-9b0c1d2e3f02';
    const upgradedOrganizationId = '019a7010-4b5c-7d6e-8f7a-9b0c1d2e3f03';
    const signal = new AbortController().signal;
    const clock = {
      now: () => new Date(),
      sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    };
    const etag = '"fixture-generation"';
    let sequence = 0x60;

    function nextUploadId(): string {
      sequence += 1;
      return `019a7010-4b5c-7d6e-8f7a-9b0c1d2e3f${sequence.toString(16).padStart(2, '0')}`;
    }

    function fixtures() {
      const tenant: TenantTransactionRunner = service().get(TenantTransactionRunner);
      const system: SystemTransactionRunner = service().get(SystemTransactionRunner);
      const work = new DrizzleImportSourceUnitOfWork(
        tenant,
        new AesImportSourceReceiptCipher({
          activeKeyId: 'fixture',
          keys: [{ id: 'fixture', key: randomBytes(32).toString('base64url') }],
        }),
      );
      const sign = vi.fn<ImportSourceObjects['sign']>((input) =>
        Promise.resolve({
          uploadId: input.uploadId,
          method: 'POST',
          url: 'https://files.example.test/cadenway',
          fields: { ticket: `fixture-ticket-${randomBytes(4).toString('hex')}` },
          expiresAt: input.expiresAt.toISOString(),
        }),
      );
      const promote = vi
        .fn<ImportSourceObjects['promote']>()
        .mockResolvedValue({ status: 'stored', etag });
      const erase = vi.fn<ImportSourceObjects['erase']>().mockResolvedValue(undefined);
      const eraseOrganization = vi
        .fn<ImportSourceObjects['eraseOrganization']>()
        .mockResolvedValue(true);
      const objects: ImportSourceObjects = {
        verifyErasureAccess: () => Promise.resolve(),
        sign,
        promote,
        open: vi.fn<ImportSourceObjects['open']>().mockResolvedValue({
          sizeBytes: 2_457_600,
          chunks: (async function* () {
            yield await Promise.resolve(Buffer.alloc(0));
          })(),
          cancel: () => undefined,
        }),
        erase,
        eraseOrganization,
      };
      return {
        tenant,
        system,
        work,
        objects,
        sign,
        promote,
        erase,
        eraseOrganization,
        signTransfer: new SignImportSourceTransfer(work, objects, clock),
        read: new ReadImportSource(work, objects, clock),
        remove: new DeleteImportSource(work, objects, clock),
        cleanup: new DrizzleImportSourceCleanup(system),
      };
    }

    function declaration(uploadId: string, organizationId = importOrganizationId) {
      return {
        organizationId,
        uploadId,
        uploaderUserId: camilleMartinId,
        fileName: 'atelier-nord.json',
        contentType: 'application/json',
        sizeBytes: 2_457_600,
        expiresAt: new Date(Math.floor(Date.now() / 1_000) * 1_000 + 240_000),
      };
    }

    function asUploader<T>(organizationId: string, run: () => Promise<T>): Promise<T> {
      return runWithOrganizationContext(memberOf(organizationId), run);
    }

    function asTaskService<T>(organizationId: string, run: () => Promise<T>): Promise<T> {
      return runWithOrganizationContext(
        { organizationId, actor: { type: 'system', id: 'task-service' }, role: null, scopes: [] },
        run,
      );
    }

    async function refusal(operation: Promise<unknown>): Promise<string> {
      try {
        await operation;
      } catch (error) {
        if (error instanceof ImportSourceError) return error.reason;
        throw error;
      }
      return 'accepted';
    }

    async function rows(system: SystemTransactionRunner, uploadId: string) {
      return system.run(({ db }) =>
        db.select().from(importSources).where(eq(importSources.uploadId, uploadId)),
      );
    }

    afterAll(async () => {
      const system: SystemTransactionRunner = service().get(SystemTransactionRunner);
      await system.run(async ({ db }) => {
        for (const organizationId of [
          importOrganizationId,
          deletedOrganizationId,
          upgradedOrganizationId,
        ]) {
          await db.delete(importSources).where(eq(importSources.organizationId, organizationId));
          await db
            .delete(importSourceOrganizationFences)
            .where(eq(importSourceOrganizationFences.organizationId, organizationId));
        }
      });
    });

    it('replays the sealed grant per organization and counts the source in no quota', async () => {
      const { tenant, system, signTransfer, read, promote } = fixtures();
      const uploadId = nextUploadId();
      const declared = declaration(uploadId);

      // Two equivalent signings in parallel answer the same original grant.
      const [first, second] = await asUploader(importOrganizationId, () =>
        Promise.all([signTransfer.execute(declared), signTransfer.execute(declared)]),
      );
      expect(second).toEqual(first);
      expect(await asUploader(importOrganizationId, () => signTransfer.execute(declared))).toEqual(
        first,
      );
      expect(
        await refusal(
          asUploader(importOrganizationId, () =>
            signTransfer.execute({ ...declared, sizeBytes: 2_457_601 }),
          ),
        ),
      ).toBe('key-reused');

      // The signed fields are stored encrypted only.
      const [stored] = await rows(system, uploadId);
      expect(stored?.ciphertext?.toString('utf8')).not.toContain('fixture-ticket');

      // Another organization neither sees nor reads the source.
      expect(
        await asUploader(otherOrganizationId, () =>
          tenant.run(({ db }) => db.select().from(importSources)),
        ),
      ).toEqual([]);
      expect(
        await refusal(
          asTaskService(otherOrganizationId, () =>
            read.execute({ organizationId: otherOrganizationId, uploadId, signal }),
          ),
        ),
      ).toBe('not-found');

      // A rejected first transfer publishes nothing; the corrected one is published once.
      promote.mockResolvedValueOnce({ status: 'mismatch' });
      expect(
        await refusal(
          asTaskService(importOrganizationId, () =>
            read.execute({ organizationId: importOrganizationId, uploadId, signal }),
          ),
        ),
      ).toBe('upload-metadata-mismatch');
      expect((await rows(system, uploadId))[0]).toMatchObject({
        status: 'pending',
        storedEtag: null,
        promotionStartedAt: null,
      });
      await asTaskService(importOrganizationId, () =>
        read.execute({ organizationId: importOrganizationId, uploadId, signal }),
      );
      await asTaskService(importOrganizationId, () =>
        read.execute({ organizationId: importOrganizationId, uploadId, signal }),
      );
      expect(promote).toHaveBeenCalledTimes(2);
      expect((await rows(system, uploadId))[0]).toMatchObject({
        status: 'stored',
        storedEtag: etag,
        promotionStartedAt: null,
      });

      // The source counts toward no quota and appears in no Billing usage snapshot.
      expect(
        await asUploader(importOrganizationId, () =>
          tenant.run((scope) =>
            new DrizzleAttachmentTransaction(
              scope,
              importOrganizationId,
              vi.fn(),
              undefined,
            ).lockAndReadStorageAdmission(true),
          ),
        ),
      ).toMatchObject({ usedBytes: 0n });
      expect(
        await asTaskService(importOrganizationId, () =>
          new DrizzleBillingAttachmentUsageReader(tenant).read(importOrganizationId, null, 101),
        ),
      ).toMatchObject({ items: [] });
    });

    it('refuses the first signing after a deletion, in either order and concurrently', async () => {
      const { system, signTransfer, remove, erase, sign } = fixtures();

      // Deletion first: a tombstone refuses the delayed first signing.
      const deletedFirst = nextUploadId();
      await expect(
        asTaskService(importOrganizationId, () =>
          remove.execute({ organizationId: importOrganizationId, uploadId: deletedFirst, signal }),
        ),
      ).resolves.toEqual({ found: false });
      expect(
        await refusal(
          asUploader(importOrganizationId, () => signTransfer.execute(declaration(deletedFirst))),
        ),
      ).toBe('upload-expired');
      expect(sign).not.toHaveBeenCalled();
      expect(erase).not.toHaveBeenCalled();
      expect((await rows(system, deletedFirst))[0]).toMatchObject({
        status: 'deleted',
        uploaderUserId: null,
      });

      // Signing first: the deletion fences the source and erases its objects.
      const signedFirst = nextUploadId();
      await asUploader(importOrganizationId, () => signTransfer.execute(declaration(signedFirst)));
      await expect(
        asTaskService(importOrganizationId, () =>
          remove.execute({ organizationId: importOrganizationId, uploadId: signedFirst, signal }),
        ),
      ).resolves.toEqual({ found: true });
      expect(erase).toHaveBeenCalledExactlyOnceWith(
        { organizationId: importOrganizationId, uploadId: signedFirst },
        signal,
      );
      expect(
        await refusal(
          asUploader(importOrganizationId, () => signTransfer.execute(declaration(signedFirst))),
        ),
      ).toBe('upload-expired');

      // Concurrently: whichever commits first, no grant survives the deletion.
      for (let round = 0; round < 5; round += 1) {
        const raced = nextUploadId();
        const [signed, deleted] = await Promise.allSettled([
          asUploader(importOrganizationId, () => signTransfer.execute(declaration(raced))),
          asTaskService(importOrganizationId, () =>
            remove.execute({ organizationId: importOrganizationId, uploadId: raced, signal }),
          ),
        ]);
        expect(deleted.status).toBe('fulfilled');
        const found = deleted.status === 'fulfilled' && deleted.value.found;
        if (signed.status === 'fulfilled') {
          expect(found).toBe(true);
        } else {
          expect(signed.reason).toMatchObject({ reason: 'upload-expired' });
          expect(found).toBe(false);
        }
        expect((await rows(system, raced))[0]?.status).toBe('deleted');
        expect(
          await refusal(
            asUploader(importOrganizationId, () => signTransfer.execute(declaration(raced))),
          ),
        ).toBe('upload-expired');
      }
    });

    it('gives a promotion one owner across two reads, a deletion and a cleanup', async () => {
      const { system, signTransfer, read, remove, promote, erase, cleanup, objects } = fixtures();
      const uploadId = nextUploadId();
      await asUploader(importOrganizationId, () => signTransfer.execute(declaration(uploadId)));
      const due = (): Promise<unknown> =>
        system.run(({ db }) =>
          db
            .update(importSources)
            .set({ cleanupAfter: new Date(Date.now() - 1_000) })
            .where(eq(importSources.uploadId, uploadId)),
        );

      // Read A claims the promotion in a committed transaction and blocks in its copy.
      let finishCopy: () => void = () => undefined;
      const copying = new Promise<void>((resolve) => {
        finishCopy = resolve;
      });
      let copyStarted: () => void = () => undefined;
      const started = new Promise<void>((resolve) => {
        copyStarted = resolve;
      });
      promote.mockImplementationOnce(async () => {
        copyStarted();
        await copying;
        return { status: 'stored', etag };
      });
      const readA = asTaskService(importOrganizationId, () =>
        read.execute({ organizationId: importOrganizationId, uploadId, signal }),
      );
      await started;
      const [claimed] = await rows(system, uploadId);
      expect(claimed?.promotionToken).not.toBeNull();

      // Read B finds the live claim and waits instead of copying or clearing it.
      const readB = asTaskService(importOrganizationId, () =>
        read.execute({ organizationId: importOrganizationId, uploadId, signal }),
      );
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(promote).toHaveBeenCalledOnce();
      expect((await rows(system, uploadId))[0]?.promotionToken).toBe(claimed?.promotionToken);

      // The deletion lands during the copy; the cleanup never takes the claimed source.
      await asTaskService(importOrganizationId, () =>
        remove.execute({ organizationId: importOrganizationId, uploadId, signal }),
      );
      await due();
      expect(await cleanup.claim(20, 300_000)).toEqual([]);

      // A's copy ends: A releases its own claim and publishes nothing; B sees the deletion.
      finishCopy();
      expect(await refusal(readA)).toBe('not-found');
      expect(await refusal(readB)).toBe('not-found');
      expect((await rows(system, uploadId))[0]).toMatchObject({
        status: 'deleted',
        storedEtag: null,
        promotionToken: null,
      });

      // The cleanup then erases both keys and forgets the source.
      erase.mockClear();
      await due();
      await expect(new CleanImportSources(cleanup, objects).execute({ signal })).resolves.toEqual({
        erased: 1,
        failures: 0,
      });
      expect(erase).toHaveBeenCalledExactlyOnceWith(
        { organizationId: importOrganizationId, uploadId },
        signal,
      );
      expect(await rows(system, uploadId)).toEqual([]);
    });

    it('keeps an ambiguous promotion until its lease has passed, then cleans up both keys', async () => {
      const { system, signTransfer, read, remove, promote, erase, cleanup, objects } = fixtures();
      const uploadId = nextUploadId();
      await asUploader(importOrganizationId, () => signTransfer.execute(declaration(uploadId)));
      promote.mockRejectedValueOnce(new ImportSourceUnavailable());
      await expect(
        asTaskService(importOrganizationId, () =>
          read.execute({ organizationId: importOrganizationId, uploadId, signal }),
        ),
      ).rejects.toBeInstanceOf(ImportSourceUnavailable);
      const [ambiguous] = await rows(system, uploadId);
      expect(ambiguous?.promotionToken).not.toBeNull();
      await asTaskService(importOrganizationId, () =>
        remove.execute({ organizationId: importOrganizationId, uploadId, signal }),
      );
      const due = (): Promise<unknown> =>
        system.run(({ db }) =>
          db
            .update(importSources)
            .set({ cleanupAfter: new Date(Date.now() - 1_000) })
            .where(eq(importSources.uploadId, uploadId)),
        );
      await due();
      expect(await cleanup.claim(20, 300_000)).toEqual([]);

      await system.run(({ db }) =>
        db
          .update(importSources)
          .set({ promotionStartedAt: new Date(Date.now() - 180_000) })
          .where(eq(importSources.uploadId, uploadId)),
      );
      const [lease] = await cleanup.claim(20, 300_000);
      if (lease === undefined) throw new Error('The settled source was not claimed.');
      expect(lease.leasedUntil.getTime()).toBeGreaterThan(Date.now() + 290_000);
      expect(
        await cleanup.forget({ ...lease, leasedUntil: new Date(lease.leasedUntil.getTime() + 1) }),
      ).toBe(false);
      erase.mockClear();
      await due();
      await expect(new CleanImportSources(cleanup, objects).execute({ signal })).resolves.toEqual({
        erased: 1,
        failures: 0,
      });
      expect(erase).toHaveBeenCalledOnce();
      expect(await rows(system, uploadId)).toEqual([]);
    });

    it('fences and erases the import sources of an organization deleted for good', async () => {
      const { system, work, signTransfer, read, eraseOrganization, objects } = fixtures();
      const uploadId = nextUploadId();
      await asUploader(deletedOrganizationId, () =>
        signTransfer.execute(declaration(uploadId, deletedOrganizationId)),
      );
      const asDeletion = <T>(run: () => Promise<T>): Promise<T> =>
        runWithOrganizationContext(
          {
            organizationId: deletedOrganizationId,
            actor: { type: 'system', id: null },
            role: null,
            scopes: [],
          },
          run,
        );

      await asDeletion(() =>
        new FenceOrganizationImportSources(work, clock).execute({
          organizationId: deletedOrganizationId,
        }),
      );
      expect((await rows(system, uploadId))[0]?.status).toBe('deleted');
      expect(
        await refusal(
          asUploader(deletedOrganizationId, () =>
            signTransfer.execute(declaration(nextUploadId(), deletedOrganizationId)),
          ),
        ),
      ).toBe('upload-expired');
      expect(
        await refusal(
          asTaskService(deletedOrganizationId, () =>
            read.execute({ organizationId: deletedOrganizationId, uploadId, signal }),
          ),
        ),
      ).toBe('not-found');

      const erasure = new EraseOrganizationImportSources(work, objects);
      await system.run(({ db }) =>
        db
          .update(importSources)
          .set({ promotionToken: randomUUID(), promotionStartedAt: new Date() })
          .where(eq(importSources.uploadId, uploadId)),
      );
      await expect(
        asDeletion(() => erasure.execute({ organizationId: deletedOrganizationId, signal })),
      ).resolves.toEqual({ done: false });
      expect(eraseOrganization).not.toHaveBeenCalled();
      await system.run(({ db }) =>
        db
          .update(importSources)
          .set({ promotionToken: null, promotionStartedAt: null })
          .where(eq(importSources.uploadId, uploadId)),
      );
      await expect(
        asDeletion(() => erasure.execute({ organizationId: deletedOrganizationId, signal })),
      ).resolves.toEqual({ done: false });
      await expect(
        asDeletion(() => erasure.execute({ organizationId: deletedOrganizationId, signal })),
      ).resolves.toEqual({ done: true });
      expect(eraseOrganization).toHaveBeenCalledWith(deletedOrganizationId, signal);
      expect(await rows(system, uploadId)).toEqual([]);
    });

    it('fences at start-up an organization deleted before the import sources existed', async () => {
      const { system, work, signTransfer, eraseOrganization, objects } = fixtures();
      const uploadId = nextUploadId();
      // A source signed before the deletion was recorded without its import fence, as by a
      // release before this one or an older replica after a rollback.
      await asUploader(upgradedOrganizationId, () =>
        signTransfer.execute(declaration(uploadId, upgradedOrganizationId)),
      );
      const deletedAt = new Date(Date.now() - 86_400_000);
      await system.run(({ db }) =>
        db.insert(organizationDeletions).values({
          organizationId: upgradedOrganizationId,
          status: 'deleted',
          deletionSequence: 0,
          deletedAt,
          eraseAfter: deletedAt,
          erasurePhase: 'done',
          erasedAt: deletedAt,
        }),
      );
      expect(
        await system.run(({ db }) =>
          db
            .select()
            .from(importSourceOrganizationFences)
            .where(eq(importSourceOrganizationFences.organizationId, upgradedOrganizationId)),
        ),
      ).toEqual([]);

      await service().get(ReconcileImportSourceFencesHandler).onApplicationBootstrap();
      const [fence] = await system.run(({ db }) =>
        db
          .select()
          .from(importSourceOrganizationFences)
          .where(eq(importSourceOrganizationFences.organizationId, upgradedOrganizationId)),
      );
      expect(fence?.erasedAt).toBeNull();
      expect(fence?.eraseAfter.getTime()).toBeGreaterThan(Date.now() + 540_000);
      expect((await rows(system, uploadId))[0]?.status).toBe('deleted');
      expect(
        await refusal(
          asUploader(upgradedOrganizationId, () =>
            signTransfer.execute(declaration(nextUploadId(), upgradedOrganizationId)),
          ),
        ),
      ).toBe('upload-expired');
      // A second start-up keeps the fence as it is.
      await service().get(ReconcileImportSourceFencesHandler).onApplicationBootstrap();
      const [kept] = await system.run(({ db }) =>
        db
          .select()
          .from(importSourceOrganizationFences)
          .where(eq(importSourceOrganizationFences.organizationId, upgradedOrganizationId)),
      );
      expect(kept?.eraseAfter).toEqual(fence?.eraseAfter);

      // Once due, the cleanup job erases its import objects and sources, then records it.
      await system.run(({ db }) =>
        db
          .update(importSourceOrganizationFences)
          .set({ eraseAfter: new Date(Date.now() - 1_000) })
          .where(eq(importSourceOrganizationFences.organizationId, upgradedOrganizationId)),
      );
      const fenced = new EraseFencedOrganizations(
        new DrizzleImportSourceFenceQueue(system),
        new EraseOrganizationImportSources(work, objects),
      );
      await expect(
        fenced.execute({
          signal,
          inOrganization: (organizationId, run) =>
            runWithOrganizationContext(
              { organizationId, actor: { type: 'system', id: null }, role: null, scopes: [] },
              run,
            ),
        }),
      ).resolves.toMatchObject({ erased: 1, failures: 0 });
      expect(eraseOrganization).toHaveBeenCalledWith(upgradedOrganizationId, signal);
      expect(await rows(system, uploadId)).toEqual([]);
      const [finished] = await system.run(({ db }) =>
        db
          .select()
          .from(importSourceOrganizationFences)
          .where(eq(importSourceOrganizationFences.organizationId, upgradedOrganizationId)),
      );
      expect(finished?.erasedAt).not.toBeNull();
      await system.run(({ db }) =>
        db
          .delete(organizationDeletions)
          .where(eq(organizationDeletions.organizationId, upgradedOrganizationId)),
      );
    });
  });

  it('answers the liveness probe without a token', async () => {
    const response = await request(service().getHttpServer()).get('/health/live');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ status: 'ok' });
  });

  it('is ready once PostgreSQL answers the application role and NATS the storage user', async () => {
    const response = await request(service().getHttpServer()).get('/health/ready');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      status: 'ok',
      details: { postgres: { status: 'up' }, nats: { status: 'up' } },
    });
  });

  it('refuses a route of the application without an internal token', async () => {
    const response = await request(service().getHttpServer()).get('/internal/v1/wiring-probe');

    expect(response.status).toBe(401);
    expect(response.headers['content-type']).toMatch(/^application\/problem\+json/u);
    expect(response.body).toMatchObject({ status: 401, code: 'auth.token-missing' });
  });

  it('serves a route to a trusted issuer acting for a member of the organization', async () => {
    const token = await signer.sign('storage-service', {
      actor: { type: 'user', id: camilleMartinId },
      organizationId: atelierNordId,
    });

    const response = await request(service().getHttpServer())
      .get('/internal/v1/wiring-probe')
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ reached: true });
  });

  it('mounts an authenticated account avatar path and hides absent derivatives without caching', async () => {
    const token = await signer.sign('storage-service', {
      actor: { type: 'user', id: camilleMartinId },
      organizationId: null,
    });
    const assetId = '019a7003-4d5e-7f6a-8b9c-0d1e2f3a4b99';
    const response = await request(service().getHttpServer())
      .get(`/internal/v1/avatars/${assetId}`)
      .query({ ownerUserId: camilleMartinId })
      .set('Authorization', `Bearer ${token}`)
      .set('If-None-Match', '*');
    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ code: 'media.not-found' });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('retains the original media receipt and the elected candidate through retirement', async () => {
    const owner = { kind: 'avatar', id: randomUUID() } as const;
    const uploadId = '019a7003-4d5e-7f6a-8b9c-0d1e2f3a4b98';
    const candidateId = '019a7003-4d5e-7f6a-8b9c-0d1e2f3a4b96';
    const rejectedId = '019a7003-4d5e-7f6a-8b9c-0d1e2f3a4b97';
    const now = new Date();
    const expiresAt = new Date(Math.floor(now.getTime() / 1_000) * 1_000 + 60_000);
    const upload = ProfileMediaUpload.reserve(
      {
        owner,
        uploadId,
        uploaderUserId: owner.id,
        contentType: 'image/png',
        sizeBytes: 24,
        expiresAt,
      },
      now,
    );
    const capability = {
      uploadId,
      url: 'https://files.example.test/fixture',
      method: 'POST' as const,
      fields: { key: 'profile-media/staging/fixture' },
      expiresAt: expiresAt.toISOString(),
    };
    const cipher = new AesProfileMediaReceiptCipher('fixture', [
      { id: 'fixture', key: randomBytes(32).toString('base64url') },
    ]);
    const runner: SystemTransactionRunner = service().get(SystemTransactionRunner);
    await runner.run(async (scope) => {
      const uploads = new DrizzleProfileMediaTransaction(scope, owner, cipher);
      await uploads.lockOwner(owner);
      await uploads.insertUpload(upload);
      const lease = await uploads.claimSigning(owner, uploadId);
      if (lease === null) throw new Error('Media test lease unavailable.');
      expect(await uploads.completeSigning(owner, uploadId, lease, capability)).toBe(true);
      await uploads.registerCandidate(owner, uploadId, candidateId, 'preserve');
      await uploads.registerCandidate(owner, uploadId, rejectedId, 'candidate');
    });
    await runner.run(async (scope) => {
      const uploads = new DrizzleProfileMediaTransaction(scope, owner, cipher);
      await uploads.lockOwner(owner);
      expect(await uploads.findCapability(owner, uploadId)).toEqual(capability);
      const receipt = await scope.client.query(
        `select receipt_expires_at between statement_timestamp() + interval '23 hours'
          and statement_timestamp() + interval '25 hours' as retained
          from profile_media_receipts where owner_id = $1 and upload_id = $2`,
        [owner.id, uploadId],
      );
      expect(receipt.rows).toEqual([{ retained: true }]);
      const prepared = upload.prepare(
        {
          candidateId,
          source: { contentType: 'image/png', sizeBytes: 24, width: 256, height: 256, frames: 1 },
          derivative: {
            contentType: 'image/png',
            sizeBytes: 32,
            width: 256,
            height: 256,
            metadataFree: true,
          },
        },
        now,
      );
      expect(await uploads.electCandidate(prepared, candidateId)).toBe(true);
      await uploads.scheduleCandidateCleanup(owner, uploadId, rejectedId);
      await uploads.scheduleCandidateCleanup(owner, uploadId, candidateId);
      await uploads.saveUpload(prepared.retire());
      await uploads.scheduleCleanup(owner, uploadId);
      const cleanup = new DrizzleProfileMediaCleanupTransaction(scope, owner);
      expect(await cleanup.claim(3)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ objectId: candidateId, retention: 'preserve' }),
          expect.objectContaining({ objectId: rejectedId, retention: 'transient' }),
        ]),
      );
      await scope.client.query(
        "update profile_media_objects set cleanup_after = statement_timestamp() where owner_id = $1 and role = 'staging'",
        [owner.id],
      );
      expect(await cleanup.claim(3)).toEqual([
        expect.objectContaining({ objectId: uploadId, retention: 'transient' }),
      ]);
      await scope.client.query('delete from profile_media_receipts where owner_id = $1', [
        owner.id,
      ]);
      await scope.client.query('delete from profile_media_objects where owner_id = $1', [owner.id]);
      await scope.client.query('delete from profile_media_uploads where owner_id = $1', [owner.id]);
      await scope.client.query('delete from profile_media_owners where owner_id = $1', [owner.id]);
    });
  });

  it('replays the original media grant after restart and refuses to reissue a pre-receipt staging key', async () => {
    const owner = { kind: 'avatar', id: randomUUID() } as const;
    const now = new Date();
    const expiresAt = new Date(Math.floor(now.getTime() / 1_000) * 1_000 + 60_000);
    const declaration = {
      owner,
      uploaderUserId: owner.id,
      contentType: 'image/png',
      sizeBytes: 24,
      expiresAt,
    };
    const keyring = {
      activeKeyId: 'fixture',
      keys: [{ id: 'fixture', key: randomBytes(32).toString('base64url') }],
    };
    const cipher = new AesProfileMediaReceiptCipher(keyring.activeKeyId, keyring.keys);
    const runner: SystemTransactionRunner = service().get(SystemTransactionRunner);
    const runtime = new PostgresProfileMediaRuntime(runner);
    const uploadId = await runtime.newId();
    const pendingId = await runtime.newId();
    const endpoint = `http://127.0.0.1${uploadTransferPath}`;
    const original = new UploadTransferTicket(endpoint, keyring);
    const capability = {
      uploadId,
      ...original.issue({
        key: `profile-media/staging/${uploadId}`,
        contentType: declaration.contentType,
        sizeBytes: declaration.sizeBytes,
        expiresAt: expiresAt.toISOString(),
      }),
    };
    await runner.run(async (scope) => {
      const uploads = new DrizzleProfileMediaTransaction(scope, owner, cipher);
      await uploads.lockOwner(owner);
      await uploads.insertUpload(ProfileMediaUpload.reserve({ ...declaration, uploadId }, now));
      await uploads.insertUpload(
        ProfileMediaUpload.reserve({ ...declaration, uploadId: pendingId }, now),
      );
      const lease = await uploads.claimSigning(owner, uploadId);
      if (lease === null) throw new Error('Media test lease unavailable.');
      expect(await uploads.completeSigning(owner, uploadId, lease, capability)).toBe(true);
    });

    vi.resetModules();
    const restarted =
      await import('../src/infrastructure/object-storage/upload-transfer-ticket.js');
    const tickets = new restarted.UploadTransferTicket(endpoint, keyring);
    const objects = new S3ProfileMediaObjects(
      'profile-fixture',
      { region: 'us-east-1' },
      endpoint,
      false,
      tickets,
    );
    try {
      const transfer = new SignProfileMediaTransfer(
        {
          run: (binding, work) =>
            runner.run((scope) => work(new DrizzleProfileMediaTransaction(scope, binding, cipher))),
        },
        objects,
        runtime,
      );
      const replay = await transfer.execute({ ...declaration, uploadId });
      expect(replay.capability).toEqual(capability);
      expect(tickets.open(replay.capability.fields.ticket ?? '')).toBeNull();
      await expect(transfer.execute({ ...declaration, uploadId: pendingId })).rejects.toMatchObject(
        {
          reason: 'upload-expired',
        },
      );
    } finally {
      objects.onModuleDestroy();
    }
  });

  it('refuses a token signed for another service', async () => {
    const token = await signer.sign('document-service', {
      actor: { type: 'user', id: camilleMartinId },
      organizationId: atelierNordId,
    });

    const response = await request(service().getHttpServer())
      .get('/internal/v1/wiring-probe')
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(401);
    expect(response.body).toMatchObject({
      code: 'auth.token-invalid',
      details: { reason: 'audience' },
    });
  });

  it('lets the application role read and write the platform tables of its organization only', async () => {
    const tenant = service().get(TenantTransactionRunner);
    const countAll = async (organizationId: string): Promise<Record<string, number>> =>
      runWithOrganizationContext(memberOf(organizationId), () =>
        tenant.run(async (tx) => {
          const counts = await tx.client.query(
            `select 'outbox_events' as name, count(*)::int as rows from outbox_events
             union all select 'event_versions', count(*)::int from event_versions
             union all select 'idempotency_keys', count(*)::int from idempotency_keys`,
          );
          const rows = counts.rows as readonly { readonly name: string; readonly rows: number }[];
          return Object.fromEntries(rows.map(({ name, rows: count }) => [name, count]));
        }),
      );

    // Sent rather than pending: the relay must have nothing to publish.
    await runWithOrganizationContext(memberOf(atelierNordId), () =>
      tenant.run(async (tx) => {
        await tx.client.query(
          `insert into outbox_events
             (id, event_name, subject, stream, organization_id, payload, status, sent_at)
           values (uuidv7(), 'file.wiring-probe.v1', 'evt.file.wiring-probe.v1', 'EVENTS', $1,
                   '{}', 'sent', now())`,
          [atelierNordId],
        );
        await tx.client.query(
          `insert into event_versions (consumer, organization_id, aggregate_key, version)
           values ('storage-service__wiring-probe', $1, 'file:wiring-probe', 1)`,
          [atelierNordId],
        );
        await tx.client.query(
          `update event_versions set version = 2 where aggregate_key = 'file:wiring-probe'`,
        );
        await tx.client.query(
          `insert into idempotency_keys
             (organization_id, key, request_fingerprint, response_status, response_headers,
              expires_at)
           values ($1, 'wiring-probe', 'fingerprint', 201, '{}', now() + interval '1 day')`,
          [atelierNordId],
        );
        await tx.client.query(
          `insert into processed_events (consumer, event_id)
           values ('storage-service__wiring-probe', uuidv7())`,
        );
      }),
    );

    expect(await countAll(atelierNordId)).toEqual({
      outbox_events: 1,
      event_versions: 1,
      idempotency_keys: 1,
    });
    expect(await countAll(otherOrganizationId)).toEqual({
      outbox_events: 0,
      event_versions: 0,
      idempotency_keys: 0,
    });
    await expect(
      runWithOrganizationContext(memberOf(otherOrganizationId), () =>
        tenant.run((tx) =>
          tx.client.query(
            `insert into event_versions (consumer, organization_id, aggregate_key, version)
             values ('storage-service__wiring-probe', $1, 'file:wiring-probe-2', 1)`,
            [atelierNordId],
          ),
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    const deleted = await runWithOrganizationContext(memberOf(atelierNordId), () =>
      tenant.run(async (tx) => {
        const counts: number[] = [];
        for (const table of platformTables) {
          counts.push((await tx.client.query(`delete from ${table} returning 1`)).rows.length);
        }
        return counts;
      }),
    );
    expect(deleted).toEqual([1, 1, 1, 1]);
  });

  it('refuses any change of structure to the application role', async () => {
    const system = service().get(SystemTransactionRunner);
    const statements = [
      'create table wiring_probe (id integer)',
      'alter table outbox_events add column wiring_probe integer',
      'alter table outbox_events no force row level security',
      'drop table processed_events',
      'truncate idempotency_keys',
      'create schema wiring_probe',
    ];

    for (const statement of statements) {
      await expect(system.run((tx) => tx.client.query(statement))).rejects.toMatchObject({
        code: '42501',
      });
    }
  });

  it('keeps the migration journal out of reach of the application role', async () => {
    const system = service().get(SystemTransactionRunner);

    await expect(
      system.run((tx) => tx.client.query('delete from drizzle.__drizzle_migrations')),
    ).rejects.toMatchObject({ code: '42501', message: 'permission denied for schema drizzle' });

    const journal = await migrator.query<{ applied: number }>(
      'select count(*)::int as applied from drizzle.__drizzle_migrations',
    );
    expect(journal.rows).toEqual([{ applied: appliedMigrations }]);
  });

  it('runs the outbox relay and marks an acknowledged event as sent', async () => {
    const tenant = service().get(TenantTransactionRunner);
    const eventId = randomUUID();
    await runWithOrganizationContext(memberOf(atelierNordId), () =>
      tenant.run((tx) =>
        tx.client.query(
          `insert into outbox_events (id, event_name, subject, stream, organization_id, payload)
           values ($2, 'file.wiring-probe.v1', 'evt.file.wiring-probe.v1', 'EVENTS', $1,
                   jsonb_build_object('id', $2::uuid::text, 'organizationId', $1::uuid::text))`,
          [atelierNordId, eventId],
        ),
      ),
    );

    await vi.waitFor(
      async () => {
        const result = await runWithOrganizationContext(memberOf(atelierNordId), () =>
          tenant.run((tx) =>
            tx.client.query(
              'select status, sent_at is not null as sent from outbox_events where id = $1',
              [eventId],
            ),
          ),
        );
        expect(result.rows[0]).toEqual({ status: 'sent', sent: true });
      },
      { timeout: 10_000, interval: 100 },
    );

    const response = await request(service().getHttpServer()).get('/health/ready');
    expect(response.status).toBe(200);
  });

  it('applies Billing snapshots once and retains the latest byte ceiling across reordered delivery', async () => {
    const tenant = service().get(TenantTransactionRunner);
    const organizationId = randomUUID();
    const consumer = 'storage-service__apply-storage-byte-entitlement';
    const first: SubscriptionChangedV1 = {
      id: randomUUID(),
      occurredAt: '2026-11-21T14:08:00.000Z',
      organizationId,
      actor: { type: 'system', id: 'billing-service' },
      version: 2,
      plan: 'team',
      seatLimit: 18,
      storageByteLimit: 100_000_000_000,
    };
    const publish = (event: SubscriptionChangedV1): void => {
      expect(
        brokerAccepts(
          { NATS_USER: 'billing', NATS_PASSWORD: 'billing' },
          '--inbox-prefix',
          '_INBOX.billing',
          'pub',
          'evt.subscription.changed.v1',
          JSON.stringify(event),
        ),
      ).toBe(true);
    };
    const processed = async (eventId: string): Promise<void> => {
      await vi.waitFor(
        async () => {
          const result = await runWithOrganizationContext(memberOf(organizationId), () =>
            tenant.run((tx) =>
              tx.client.query(
                'select event_id from processed_events where consumer = $1 and event_id = $2',
                [consumer, eventId],
              ),
            ),
          );
          expect(result.rows).toHaveLength(1);
        },
        { timeout: 10_000, interval: 50 },
      );
    };
    const current = async (): Promise<readonly unknown[]> =>
      runWithOrganizationContext(memberOf(organizationId), () =>
        tenant.run(async (tx) => {
          const result = await tx.client.query(
            'select version::text, limit_bytes::text from storage_byte_entitlements where organization_id = $1',
            [organizationId],
          );
          return result.rows;
        }),
      );
    const redeliveries = (): number => {
      const info = compose(
        'exec',
        '-T',
        '--env',
        'NATS_USER=storage',
        '--env',
        'NATS_PASSWORD=storage',
        'nats-streams',
        'nats',
        '--timeout',
        '2s',
        '--inbox-prefix',
        '_INBOX.storage',
        'consumer',
        'info',
        'EVENTS',
        consumer,
        '--json',
      );
      const parsed: unknown = JSON.parse(info);
      return z.object({ num_redelivered: z.number() }).parse(parsed).num_redelivered;
    };

    publish(first);
    await processed(first.id);
    expect(await current()).toEqual([{ version: '2', limit_bytes: '100000000000' }]);

    const older = { ...first, id: randomUUID(), version: 1, storageByteLimit: 50_000_000_000 };
    publish(older);
    await processed(older.id);
    expect(await current()).toEqual([{ version: '2', limit_bytes: '100000000000' }]);

    publish(first);
    const equal = { ...first, id: randomUUID() };
    publish(equal);
    await processed(equal.id);
    expect(await current()).toEqual([{ version: '2', limit_bytes: '100000000000' }]);

    const retry = {
      ...first,
      id: randomUUID(),
      version: 3,
      storageByteLimit: 120_000_000_000,
      actor: { type: 'system' as const, id: 'task-service' },
    };
    publish(retry);
    await vi.waitFor(
      () => {
        expect(redeliveries()).toBeGreaterThan(0);
      },
      {
        timeout: 10_000,
        interval: 100,
      },
    );
    const rejected = await runWithOrganizationContext(memberOf(organizationId), () =>
      tenant.run((tx) =>
        tx.client.query(
          'select event_id from processed_events where consumer = $1 and event_id = $2',
          [consumer, retry.id],
        ),
      ),
    );
    expect(rejected.rows).toEqual([]);
    expect(await current()).toEqual([{ version: '2', limit_bytes: '100000000000' }]);
    const next = { ...retry, id: randomUUID(), actor: first.actor };
    publish(next);
    await processed(next.id);
    expect(await current()).toEqual([{ version: '3', limit_bytes: '120000000000' }]);

    const other = await runWithOrganizationContext(memberOf(otherOrganizationId), () =>
      tenant.run((tx) =>
        tx.client.query(
          'select organization_id from storage_byte_entitlements where organization_id = $1',
          [organizationId],
        ),
      ),
    );
    expect(other.rows).toEqual([]);
  }, 30_000);

  it('recovers a missed Billing snapshot from the signed entitlement without another subscription change', async () => {
    const tenant = service().get(TenantTransactionRunner);
    const organizationId = randomUUID();
    const consumer = 'storage-service__apply-storage-byte-entitlement';
    const team: SubscriptionChangedV1 = {
      id: randomUUID(),
      occurredAt: '2026-11-21T14:08:00.000Z',
      organizationId,
      actor: { type: 'system', id: 'billing-service' },
      version: 2,
      plan: 'team',
      seatLimit: 18,
      storageByteLimit: 100_000_000_000,
    };
    const publish = (event: SubscriptionChangedV1): void => {
      expect(
        brokerAccepts(
          { NATS_USER: 'billing', NATS_PASSWORD: 'billing' },
          '--inbox-prefix',
          '_INBOX.billing',
          'pub',
          'evt.subscription.changed.v1',
          JSON.stringify(event),
        ),
      ).toBe(true);
    };
    const current = async (): Promise<readonly unknown[]> =>
      runWithOrganizationContext(memberOf(organizationId), () =>
        tenant.run(async (tx) => {
          const result = await tx.client.query(
            'select version::text, limit_bytes::text from storage_byte_entitlements where organization_id = $1',
            [organizationId],
          );
          return result.rows;
        }),
      );
    const processed = async (eventId: string): Promise<readonly unknown[]> =>
      runWithOrganizationContext(memberOf(organizationId), () =>
        tenant.run(async (tx) => {
          const result = await tx.client.query(
            'select event_id from processed_events where consumer = $1 and event_id = $2',
            [consumer, eventId],
          );
          return result.rows;
        }),
      );

    publish(team);
    await vi.waitFor(
      async () => {
        expect(await current()).toEqual([{ version: '2', limit_bytes: '100000000000' }]);
      },
      { timeout: 10_000, interval: 50 },
    );
    // The return to Free never reaches the projection: its delivery is refused, as a dead letter
    // or a release that refused it would leave it.
    const lost = {
      ...team,
      id: randomUUID(),
      version: 3,
      plan: 'free',
      seatLimit: 10,
      storageByteLimit: 5_000_000_000,
      actor: { type: 'system' as const, id: 'task-service' },
    };
    publish(lost);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await processed(lost.id)).toEqual([]);
    expect(await current()).toEqual([{ version: '2', limit_bytes: '100000000000' }]);

    billingAnswers.set(organizationId, {
      plan: 'free',
      seatLimit: 10,
      storageByteLimit: 5_000_000_000,
      version: 3,
    });
    const reconcile = service().get(ReconcileStorageEntitlements);
    const inOrganization = <T>(id: string, work: () => Promise<T>): Promise<T> =>
      runWithOrganizationContext(
        { organizationId: id, actor: { type: 'system', id: null }, role: null, scopes: [] },
        work,
      );
    // Passes of the cursor over every projection, until it reaches this organization; the other
    // organizations get no answer and are passed over.
    const recovered: number[] = [];
    for (let pass = 0; pass < 5 && recovered.length === 0; pass += 1) {
      const outcome = await reconcile.execute({
        signal: new AbortController().signal,
        inOrganization,
      });
      expect(outcome.failedOrganizationIds).not.toContain(organizationId);
      if (outcome.applied > 0) recovered.push(outcome.applied);
    }

    expect(recovered).toEqual([1]);
    expect(await current()).toEqual([{ version: '3', limit_bytes: '5000000000' }]);
    const signed = billingClaims.find((claims) => claims.includes(organizationId)) ?? '';
    expect(JSON.parse(signed)).toMatchObject({ iss: 'storage-service', aud: 'billing-service' });

    // Billing answers the same version again: nothing more changes.
    await reconcile.execute({ signal: new AbortController().signal, inOrganization });
    expect(await current()).toEqual([{ version: '3', limit_bytes: '5000000000' }]);
  }, 30_000);

  it('recovers the first snapshot of an organization with attachments and no projection', async () => {
    const tenant = service().get(TenantTransactionRunner);
    const organizationId = randomUUID();
    const current = async (): Promise<readonly unknown[]> =>
      runWithOrganizationContext(memberOf(organizationId), () =>
        tenant.run(async (tx) => {
          const result = await tx.client.query(
            'select version::text, limit_bytes::text from storage_byte_entitlements where organization_id = $1',
            [organizationId],
          );
          return result.rows;
        }),
      );
    // Storage activity without a projection: its first snapshot, the migration to the current
    // Free allowance, never reached the durable.
    await runWithOrganizationContext(memberOf(organizationId), () =>
      tenant.run((tx) =>
        tx.client.query(
          `insert into attachments
             (organization_id, id, task_key, author_user_id, object_key, staging_object_key,
              file_name, content_type, size_bytes, status, scan_status, version, reserved_at, expires_at)
           values ($1, uuidv7(), 'CAD-482', $2, 'first-ready', 'first-staging',
                   'ready.txt', 'text/plain', 25000000, 'ready', 'verified', 1, now(), now())`,
          [organizationId, camilleMartinId],
        ),
      ),
    );
    expect(await current()).toEqual([]);
    billingAnswers.set(organizationId, {
      plan: 'free',
      seatLimit: 10,
      storageByteLimit: 5_000_000_000,
      version: 1,
    });
    const reconcile = service().get(ReconcileStorageEntitlements);
    const inOrganization = <T>(id: string, work: () => Promise<T>): Promise<T> =>
      runWithOrganizationContext(
        { organizationId: id, actor: { type: 'system', id: null }, role: null, scopes: [] },
        work,
      );

    await vi.waitFor(
      async () => {
        await reconcile.execute({ signal: new AbortController().signal, inOrganization });
        expect(await current()).toEqual([{ version: '1', limit_bytes: '5000000000' }]);
      },
      { timeout: 20_000, interval: 0 },
    );
  }, 30_000);

  it('lets a second worker resume the reconciliation state once the first one stopped without releasing it', async () => {
    const system: SystemTransactionRunner = service().get(SystemTransactionRunner);
    await system.run(({ db }) =>
      db.execute(sql`delete from storage_entitlement_reconciliation_cursors`),
    );
    const first = new DrizzleEntitlementReconciliationCursor(system, 1);
    const second = new DrizzleEntitlementReconciliationCursor(system, 1);
    const [atelier = '', lumen = ''] = [randomUUID(), randomUUID()].sort();

    const held = await first.acquire();
    expect(held?.state).toEqual({ after: null, retries: [] });
    const partial = { after: atelier, retries: [{ organizationId: lumen, runsLeft: 2 }] };
    await expect(first.advance(held?.id ?? '', partial)).resolves.toBe(true);
    // The first worker stops here, without releasing its lease: nobody else runs meanwhile.
    await expect(second.acquire()).resolves.toBeNull();

    await new Promise((resolve) => setTimeout(resolve, 1_200));
    const resumed = await second.acquire();
    expect(resumed?.state).toEqual(partial);
    // The first worker's lease is gone: its late writes change nothing.
    await expect(first.advance(held?.id ?? '', { after: lumen, retries: [] })).resolves.toBe(false);
    await first.release(held?.id ?? '', { after: lumen, retries: [] });
    await expect(second.advance(resumed?.id ?? '', { after: lumen, retries: [] })).resolves.toBe(
      true,
    );
    await second.release(resumed?.id ?? '', { after: lumen, retries: [] });
    const reacquired = await first.acquire();
    expect(reacquired?.state).toEqual({ after: lumen, retries: [] });
    await first.release(reacquired?.id ?? '', { after: null, retries: [] });
  });
  it('keeps a worker whose lease expired from saving its progress when it releases', async () => {
    const system: SystemTransactionRunner = service().get(SystemTransactionRunner);
    await system.run(({ db }) =>
      db.execute(sql`delete from storage_entitlement_reconciliation_cursors`),
    );
    const late = new DrizzleEntitlementReconciliationCursor(system, 1);
    const [saved = '', unsaved = ''] = [randomUUID(), randomUUID()].sort();

    const held = await late.acquire();
    await expect(late.advance(held?.id ?? '', { after: saved, retries: [] })).resolves.toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    await late.release(held?.id ?? '', {
      after: unsaved,
      retries: [{ organizationId: unsaved, runsLeft: 3 }],
    });

    const next = await new DrizzleEntitlementReconciliationCursor(system, 1).acquire();
    expect(next?.state).toEqual({ after: saved, retries: [] });
    await late.release(next?.id ?? '', { after: null, retries: [] });
  });
  it('removes the reconciliation schedule while disabled and restores it once enabled again', async () => {
    const workers = service().get(JobWorkerRegistry);
    const scheduler = service().get(JobScheduler);
    const reconcile = service().get(ReconcileStorageEntitlements);
    const handler = (enabled: boolean): ReconcileStorageEntitlementsHandler =>
      new ReconcileStorageEntitlementsHandler(
        workers,
        scheduler,
        reconcile,
        RECONCILE_STORAGE_ENTITLEMENTS_QUEUE,
        enabled,
      );
    const schedules = async (): Promise<readonly unknown[]> =>
      (
        await migrator.query<{ key: string; cron: string; timezone: string }>(
          'select key, cron, timezone from pgboss.schedule where name = $1 order by key',
          [RECONCILE_STORAGE_ENTITLEMENTS_QUEUE],
        )
      ).rows;
    const scheduled = [{ key: 'ten-minutes', cron: '*/10 * * * *', timezone: 'UTC' }];

    // This deployment starts disabled: no schedule is left behind.
    expect(await schedules()).toEqual([]);
    await handler(true).synchronizeSchedule();
    expect(await schedules()).toEqual(scheduled);
    await handler(false).synchronizeSchedule();
    expect(await schedules()).toEqual([]);
    await handler(false).synchronizeSchedule();
    expect(await schedules()).toEqual([]);
    await handler(true).synchronizeSchedule();
    expect(await schedules()).toEqual(scheduled);
    // Disabled again, so no scheduled run reaches the other tests.
    await handler(false).synchronizeSchedule();
    expect(await schedules()).toEqual([]);
  });

  it('orders the deletion events by sequence and drops every later event of a deleted organization', async () => {
    const tenant = service().get(TenantTransactionRunner);
    const organizationId = randomUUID();
    const deletionId = randomUUID();
    const publish = (subject: string, event: object, user = 'organization'): void => {
      expect(
        brokerAccepts(
          { NATS_USER: user, NATS_PASSWORD: user },
          '--inbox-prefix',
          `_INBOX.${user}`,
          'pub',
          subject,
          JSON.stringify(event),
        ),
      ).toBe(true);
    };
    const inTenant = <T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> =>
      runWithOrganizationContext(memberOf(organizationId), () =>
        tenant.run((tx) => work(tx.client as pg.PoolClient)),
      );
    const processed = async (handler: string, eventId: string): Promise<void> => {
      await vi.waitFor(
        async () => {
          const result = await inTenant((client) =>
            client.query(
              'select event_id from processed_events where consumer = $1 and event_id = $2',
              [`storage-service__${handler}`, eventId],
            ),
          );
          expect(result.rows).toHaveLength(1);
        },
        { timeout: 10_000, interval: 50 },
      );
    };
    const state = async (): Promise<readonly unknown[]> =>
      (
        await inTenant((client) =>
          client.query(
            `select status, deletion_sequence::int as sequence, erasure_phase as phase
             from organization_deletions where organization_id = $1`,
            [organizationId],
          ),
        )
      ).rows as readonly unknown[];
    const owner = { type: 'user', id: camilleMartinId };
    const scheduled = (deletionSequence: number) => ({
      id: randomUUID(),
      occurredAt: '2026-12-02T10:00:00.000Z',
      organizationId,
      actor: owner,
      version: deletionSequence + 4,
      deletionId,
      deletionSequence,
      deleteAt: '2027-01-01T10:00:00.000Z',
      organization: { name: 'Atelier Nord' },
    });

    // The cancellation of deletion 1 arrives before its scheduling, which then changes nothing.
    const cancelled = {
      id: randomUUID(),
      occurredAt: '2026-12-05T08:30:00.000Z',
      organizationId,
      actor: owner,
      version: 6,
      deletionId,
      deletionSequence: 2,
    };
    publish('evt.organization.deletion-cancelled.v1', cancelled);
    await processed('record-organization-deletion-cancelled', cancelled.id);
    const late = scheduled(1);
    publish('evt.organization.deletion-scheduled.v1', late);
    await processed('record-organization-deletion-scheduled', late.id);
    expect(await state()).toEqual([{ status: 'cancelled', sequence: 2, phase: null }]);

    const again = scheduled(3);
    publish('evt.organization.deletion-scheduled.v1', again);
    await processed('record-organization-deletion-scheduled', again.id);
    expect(await state()).toEqual([{ status: 'scheduled', sequence: 3, phase: null }]);

    // The final deletion wins even with a lower sequence, and fences the organization's data.
    const deleted = {
      id: randomUUID(),
      occurredAt: '2027-01-01T10:00:05.000Z',
      organizationId,
      actor: { type: 'system', id: 'organization-service' },
      version: 8,
      deletionId,
      deletionSequence: 2,
      ownerUserId: camilleMartinId,
      organization: { name: 'Atelier Nord' },
    };
    publish('evt.organization.deleted.v1', deleted);
    await processed('erase-deleted-organization', deleted.id);
    expect(await state()).toEqual([
      { status: 'deleted', sequence: 3, phase: 'attachment-objects' },
    ]);
    const fences = await inTenant(async (client) => ({
      attachments: (
        await client.query(
          'select organization_id from attachment_organization_tombstones where organization_id = $1',
          [organizationId],
        )
      ).rows.length,
      logo: (
        await client.query(
          `select deleted from profile_media_owners
           where owner_kind = 'organization-logo' and owner_id = $1`,
          [organizationId],
        )
      ).rows,
    }));
    expect(fences).toEqual({ attachments: 1, logo: [{ deleted: true }] });

    // Every later event of the organization changes nothing and recreates nothing.
    const after = scheduled(9);
    publish('evt.organization.deletion-scheduled.v1', after);
    await processed('record-organization-deletion-scheduled', after.id);
    publish('evt.organization.deleted.v1', { ...deleted, id: randomUUID() });
    expect(await state()).toEqual([
      { status: 'deleted', sequence: 3, phase: 'attachment-objects' },
    ]);
    const snapshot: SubscriptionChangedV1 = {
      id: randomUUID(),
      occurredAt: '2027-01-01T10:05:00.000Z',
      organizationId,
      actor: { type: 'system', id: 'billing-service' },
      version: 2,
      plan: 'team',
      seatLimit: 18,
      storageByteLimit: 100_000_000_000,
    };
    publish('evt.subscription.changed.v1', snapshot, 'billing');
    await processed('apply-storage-byte-entitlement', snapshot.id);
    const entitlements = await inTenant((client) =>
      client.query('select version from storage_byte_entitlements where organization_id = $1', [
        organizationId,
      ]),
    );
    expect(entitlements.rows).toEqual([]);
    await expect(
      runWithOrganizationContext(memberOf(organizationId), () =>
        service().get(ApplyStorageEntitlement).execute({
          organizationId,
          version: 3,
          plan: 'team',
          seatLimit: 18,
          limitBytes: 100_000_000_000n,
        }),
      ),
    ).rejects.toBeInstanceOf(AttachmentOrganizationDeleted);
    // Reads are fenced too, and answered as an unknown attachment.
    const reader = service().get(DrizzleAttachmentReader);
    await expect(
      runWithOrganizationContext(memberOf(organizationId), () =>
        reader.listLargest({ organizationId, cursor: null, limit: 10 }),
      ),
    ).rejects.toBeInstanceOf(AttachmentOrganizationDeleted);
    await expect(
      runWithOrganizationContext(memberOf(organizationId), () =>
        reader.findReady(organizationId, 'CAD-482', randomUUID()),
      ),
    ).rejects.toBeInstanceOf(AttachmentOrganizationDeleted);
  }, 60_000);

  it('erases a deleted organization in resumable steps and keeps the other organizations', async () => {
    const tenant: TenantTransactionRunner = service().get(TenantTransactionRunner);
    const system: SystemTransactionRunner = service().get(SystemTransactionRunner);
    const [deletedId, keptId] = [randomUUID(), randomUUID()];
    const attachmentId = randomUUID();
    const publicationId = randomUUID();
    const uploadId = randomUUID();
    const inOrganization = <T>(organizationId: string, work: () => Promise<T>): Promise<T> =>
      runWithOrganizationContext(
        { organizationId, actor: { type: 'system', id: null }, role: null, scopes: [] },
        work,
      );
    const erasedTables = [
      ...attachmentTables.filter(
        (table) =>
          table !== 'attachment_organization_tombstones' &&
          table !== 'attachment_reconciliation_cursors' &&
          table !== 'storage_entitlement_reconciliation_cursors',
      ),
      'profile_media_objects',
      'profile_media_receipts',
      'profile_media_uploads',
    ];
    const seed = (organizationId: string, intakeKey: string, upload: string) =>
      runWithOrganizationContext(memberOf(organizationId), () =>
        tenant.run(async (tx) => {
          const objectKey = `org/${organizationId}/${attachmentId}`;
          const statements: readonly [string, readonly unknown[]][] = [
            [
              `insert into attachments
                (organization_id, id, task_key, author_user_id, object_key, staging_object_key,
                 file_name, content_type, size_bytes, status, version, reserved_at, expires_at)
                values ($1, $2, 'CAD-482', $3, $4, $4 || '/staging', 'sprint-14.pdf',
                        'application/pdf', 128, 'pending', 1, now(), now() + interval '5 minutes')`,
              [organizationId, attachmentId, camilleMartinId, objectKey],
            ],
            [
              `insert into attachment_candidates
                (organization_id, attachment_id, object_key, cleanup_after)
                values ($1, $2, $3, now() + interval '5 minutes')`,
              [organizationId, attachmentId, `${objectKey}/candidate`],
            ],
            [
              `insert into attachment_task_tombstones (organization_id, task_key)
                values ($1, 'CAD-482')`,
              [organizationId],
            ],
            [
              `insert into attachment_upload_claims
                (organization_id, actor_id, task_key, key_digest, fingerprint, key_id, nonce,
                 ciphertext, auth_tag, expires_at)
                values ($1, $2, 'CAD-482', 'test-digest', 'test-fingerprint', 'test-key',
                        $3, $4, $5, now() + interval '1 day')`,
              [
                organizationId,
                camilleMartinId,
                Buffer.alloc(12),
                Buffer.from([1]),
                Buffer.alloc(16),
              ],
            ],
            [
              `insert into intake_attachments (organization_id, publication_id, id, status, decided_at)
                values ($1, $2, $3, 'released', now())`,
              [organizationId, publicationId, attachmentId],
            ],
            [
              `insert into intake_attachment_candidates
                (organization_id, publication_id, attachment_id, object_key, status, cleanup_after)
                values ($1, $2, $3, $4, 'fenced', now() + interval '5 minutes')`,
              [organizationId, publicationId, attachmentId, intakeKey],
            ],
            [
              `insert into intake_attachment_upload_claims
                (organization_id, publication_id, attachment_id, fingerprint, expires_at)
                values ($1, $2, $3, 'test-fingerprint', now() + interval '1 day')`,
              [organizationId, publicationId, attachmentId],
            ],
            [
              `insert into storage_byte_entitlements (organization_id, version, limit_bytes)
                values ($1, 1, 3000000000)`,
              [organizationId],
            ],
            [
              `insert into profile_media_owners (organization_id, owner_kind, owner_id)
                values ($1, 'organization-logo', $1)`,
              [organizationId],
            ],
            [
              `insert into profile_media_uploads
                (organization_id, owner_kind, owner_id, upload_id, status, uploader_user_id,
                 content_type, size_bytes, expires_at)
                values ($1, 'organization-logo', $1, $2, 'pending', $3, 'image/png', 128,
                        now() + interval '5 minutes')`,
              [organizationId, upload, camilleMartinId],
            ],
            [
              `insert into profile_media_objects
                (organization_id, owner_kind, owner_id, upload_id, object_id, role, status,
                 cleanup_after)
                values ($1, 'organization-logo', $1, $2, $2, 'staging', 'active',
                        now() + interval '5 minutes')`,
              [organizationId, upload],
            ],
            [
              `insert into profile_media_receipts (organization_id, owner_kind, owner_id, upload_id)
                values ($1, 'organization-logo', $1, $2)`,
              [organizationId, upload],
            ],
          ];
          for (const [statement, values] of statements) {
            await tx.client.query(statement, [...values]);
          }
        }),
      );
    const counts = (organizationId: string) =>
      runWithOrganizationContext(memberOf(organizationId), () =>
        tenant.run(async (tx) => {
          const result: Record<string, number> = {};
          for (const table of erasedTables) {
            const count = await tx.client.query(
              `select count(*)::int as count from ${table} where organization_id = $1`,
              [organizationId],
            );
            const rows = count.rows as readonly { readonly count: number }[];
            result[table] = rows[0]?.count ?? -1;
          }
          return result;
        }),
      );
    // Opaque Intake keys and profile media uploads are unique across organizations.
    await seed(deletedId, `intake/${attachmentId}`, uploadId);
    await seed(keptId, `intake/${randomUUID()}`, randomUUID());
    const seeded = Object.fromEntries(erasedTables.map((table) => [table, 1]));
    expect(await counts(deletedId)).toEqual(seeded);
    // A relayed fact is never sent again; a pending one stays for the relay (not due in this run).
    const [relayedFact, pendingFact] = [randomUUID(), randomUUID()];
    const outbox = (statement: string, values: readonly unknown[]) =>
      runWithOrganizationContext(memberOf(deletedId), () =>
        tenant.run((tx) => tx.client.query(statement, [...values])),
      );
    await outbox(
      `insert into outbox_events
        (id, event_name, subject, stream, organization_id, payload, status, sent_at, next_attempt_at)
        values ($1, 'file.uploaded.v1', 'evt.file.uploaded.v1', 'EVENTS', $3, '{}', 'sent', now(),
                now()),
               ($2, 'file.deleted.v1', 'evt.file.deleted.v1', 'EVENTS', $3, '{}', 'pending', null,
                now() + interval '1 day')`,
      [relayedFact, pendingFact, deletedId],
    );

    const apply = service().get(ApplyOrganizationDeletion);
    const deletedAt = new Date('2027-01-01T10:00:05Z');
    await expect(
      inOrganization(deletedId, () =>
        apply.execute({ organizationId: deletedId, deletionSequence: 2, deletedAt }),
      ),
    ).resolves.toEqual({ applied: true });
    const erasure = new DrizzleOrganizationErasureQueue(system);
    // Nothing is erased before the delay that outlasts the writes admitted before the fence.
    await expect(erasure.claimNext()).resolves.toBeNull();
    const due = (set: ReturnType<typeof sql>) =>
      system.run(({ db }) =>
        db.execute(
          sql`update organization_deletions set ${set} where organization_id = ${deletedId}::uuid`,
        ),
      );
    await due(sql`erase_after = now() - interval '1 second'`);

    const erased: string[] = [];
    let logoOutage = true;
    const attachments = new EraseOrganizationAttachments(
      new DrizzleAttachmentOrganizationErasure(tenant, system),
      {
        eraseOrganizationObjects: (organizationId) => {
          erased.push(`prefix:${organizationId}`);
          return Promise.resolve(true);
        },
        eraseIntakeObjectHistory: (_organizationId, objectKey) => {
          erased.push(objectKey);
          return Promise.resolve();
        },
      },
    );
    const logos = new EraseOrganizationLogo(new DrizzleProfileMediaOrganizationErasure(tenant), {
      eraseLogoObject: (_organizationId, object) => {
        if (logoOutage) {
          logoOutage = false;
          return Promise.reject(new Error('Object storage is unavailable.'));
        }
        erased.push(`logo:${object.objectId}`);
        return Promise.resolve();
      },
    });
    const phases: Record<
      OrganizationErasurePhase,
      'objects' | 'intake-objects' | 'records' | null
    > = {
      'attachment-objects': 'objects',
      'intake-objects': 'intake-objects',
      logos: null,
      'attachment-records': 'records',
    };
    const eraser = new EraseDeletedOrganizations(
      erasure,
      {
        async erase(organizationId, phase, signal) {
          const step = phases[phase];
          return step === null
            ? (await logos.execute({ organizationId, signal })).done
            : (await attachments.execute({ organizationId, phase: step, signal })).done;
        },
      },
      { now: () => new Date() },
    );
    const run = () => eraser.execute({ signal: new AbortController().signal, inOrganization });
    const progress = async (): Promise<readonly unknown[]> =>
      (
        await system.run(({ db }) =>
          db.execute(sql`
            select erasure_phase as phase, erased_at is not null as erased,
              leased_until > now() as waiting
            from organization_deletions where organization_id = ${deletedId}::uuid`),
        )
      ).rows;

    // The object storage outage stops the logo phase: the phase is saved and backed off.
    await expect(run()).resolves.toEqual({ steps: 3, erased: 0, failures: 1 });
    expect(await progress()).toEqual([{ phase: 'logos', erased: false, waiting: true }]);
    expect(erased).toEqual([`prefix:${deletedId}`, `intake/${attachmentId}`]);
    await expect(run()).resolves.toEqual({ steps: 0, erased: 0, failures: 0 });

    // Another worker resumes the saved phase once the backoff ends.
    await due(sql`leased_until = null`);
    // Everything is erased but a fact the relay has not sent yet: the erasure waits for it.
    await expect(run()).resolves.toMatchObject({ erased: 0, failures: 1 });
    expect(erased).toEqual([`prefix:${deletedId}`, `intake/${attachmentId}`, `logo:${uploadId}`]);
    expect(await progress()).toEqual([
      { phase: 'attachment-records', erased: false, waiting: true },
    ]);
    expect(await counts(deletedId)).toEqual(
      Object.fromEntries(erasedTables.map((table) => [table, 0])),
    );
    const facts = () =>
      outbox('select id::text as id from outbox_events where organization_id = $1 order by id', [
        deletedId,
      ]);
    expect((await facts()).rows).toEqual([{ id: pendingFact }]);

    // Once the relay has sent it, the erasure deletes it and completes: no payload survives.
    await outbox(`update outbox_events set status = 'sent', sent_at = now() where id = $1`, [
      pendingFact,
    ]);
    await due(sql`leased_until = null`);
    await expect(run()).resolves.toMatchObject({ erased: 1, failures: 0 });
    expect(await progress()).toEqual([{ phase: 'done', erased: true, waiting: null }]);
    expect((await facts()).rows).toEqual([]);
    expect(await counts(keptId)).toEqual(seeded);
    const fences = await runWithOrganizationContext(memberOf(deletedId), () =>
      tenant.run(async (tx) => ({
        attachments: (
          await tx.client.query(
            'select count(*)::int as count from attachment_organization_tombstones',
          )
        ).rows,
        logo: (
          await tx.client.query(
            `select deleted, asset_id from profile_media_owners where owner_kind = 'organization-logo'`,
          )
        ).rows,
      })),
    );
    expect(fences).toEqual({
      attachments: [{ count: 1 }],
      logo: [{ deleted: true, asset_id: null }],
    });

    // A repeated erasure or deletion changes nothing.
    await expect(run()).resolves.toEqual({ steps: 0, erased: 0, failures: 0 });
    await expect(
      inOrganization(deletedId, () =>
        apply.execute({ organizationId: deletedId, deletionSequence: null, deletedAt }),
      ),
    ).resolves.toEqual({ applied: false });

    await runWithOrganizationContext(memberOf(keptId), () =>
      tenant.run(async (tx) => {
        for (const table of [
          'attachment_upload_claims',
          'attachment_candidates',
          'attachments',
          'attachment_task_tombstones',
          'intake_attachment_upload_claims',
          'intake_attachment_candidates',
          'intake_attachments',
          'storage_byte_entitlements',
          'profile_media_objects',
          'profile_media_receipts',
          'profile_media_uploads',
          'profile_media_owners',
        ]) {
          await tx.client.query(`delete from ${table}`);
        }
      }),
    );
  }, 60_000);

  it('recovers missed deletions from the signed export and resumes after its saved cursor', async () => {
    const system = service().get(SystemTransactionRunner);
    await system.run(({ db }) => db.execute(sql`delete from organization_deletion_cursors`));
    const [first, second, third] = [randomUUID(), randomUUID(), randomUUID()];
    const tombstone = (organizationId: string) => ({
      organizationId,
      deletedAt: '2026-11-20T03:00:00Z',
      ownerUserId: camilleMartinId,
      organization: { name: 'Studio Pivot' },
    });
    const recover = service().get(RecoverDeletedOrganizations);
    const run = () =>
      recover.execute({
        signal: new AbortController().signal,
        inOrganization: (organizationId, work) =>
          runWithOrganizationContext(
            { organizationId, actor: { type: 'system', id: null }, role: null, scopes: [] },
            work,
          ),
      });
    const recorded = async (): Promise<readonly unknown[]> =>
      (
        await system.run(({ db }) =>
          db.execute(sql`
            select deletion.organization_id::text as id, deletion.status,
              deletion.deletion_sequence::int as sequence,
              fence.organization_id is not null as fenced
            from organization_deletions deletion
            left join attachment_organization_tombstones fence using (organization_id)
            where deletion.organization_id in (${first}::uuid, ${second}::uuid, ${third}::uuid)
            order by deletion.organization_id`),
        )
      ).rows;
    const fenced = (id: string) => ({ id, status: 'deleted', sequence: 0, fenced: true });
    const requested = () => organizationRequests.map(({ url }) => url);

    deletedOrganizationPages.clear();
    organizationRequests.length = 0;
    deletedOrganizationPages.set('start', { items: [tombstone(first)], nextCursor: 'page-2' });
    deletedOrganizationPages.set('page-2', { items: [tombstone(second)], nextCursor: null });
    await expect(run()).resolves.toEqual({ pages: 2, recovered: 2, failed: 0, contended: false });
    expect(await recorded()).toEqual([first, second].sort().map(fenced));
    expect(requested()).toEqual([
      '/internal/v1/deleted-organizations?limit=100',
      '/internal/v1/deleted-organizations?limit=100&cursor=page-2',
    ]);
    const claims: unknown = JSON.parse(organizationRequests[0]?.claims ?? '{}');
    expect(claims).toMatchObject({ iss: 'storage-service', aud: 'organization-service' });
    expect(JSON.stringify(claims)).not.toContain(first);

    // A deletion committed later is on the last page, which the next run reads again.
    organizationRequests.length = 0;
    deletedOrganizationPages.set('page-2', {
      items: [tombstone(second), tombstone(third)],
      nextCursor: null,
    });
    await expect(run()).resolves.toEqual({ pages: 1, recovered: 1, failed: 0, contended: false });
    expect(requested()).toEqual(['/internal/v1/deleted-organizations?limit=100&cursor=page-2']);
    expect(await recorded()).toEqual([first, second, third].sort().map(fenced));

    // A cursor the export no longer accepts starts the scan over.
    organizationRequests.length = 0;
    deletedOrganizationPages.clear();
    deletedOrganizationPages.set('start', { items: [], nextCursor: null });
    await expect(run()).resolves.toEqual({ pages: 1, recovered: 0, failed: 0, contended: false });
    expect(requested()).toEqual([
      '/internal/v1/deleted-organizations?limit=100&cursor=page-2',
      '/internal/v1/deleted-organizations?limit=100',
    ]);
    const cursor = await system.run(({ db }) =>
      db.execute(sql`
        select cursor, lease_id, full_scan_started_at is null as idle,
          last_full_scan_at is not null as scanned
        from organization_deletion_cursors`),
    );
    // The first run and the restart were full scans from the first page, both completed.
    expect(cursor.rows).toEqual([{ cursor: null, lease_id: null, idle: true, scanned: true }]);
  }, 60_000);

  it('runs against a broker that enforces the permissions of cadenway-ops', () => {
    const storage = { NATS_USER: 'storage', NATS_PASSWORD: 'storage' };

    expect(
      brokerAccepts(storage, '--inbox-prefix', '_INBOX.storage', 'stream', 'info', 'EVENTS'),
    ).toBe(true);
    expect(brokerAccepts(storage, 'stream', 'info', 'EVENTS')).toBe(false);
    for (const name of [
      'claim-intake-attachment',
      'release-intake-attachment',
      'apply-avatar-change',
      'abandon-avatar-upload',
      'delete-avatar-owner',
      'apply-organization-logo-change',
      'abandon-organization-logo-upload',
      'apply-storage-byte-entitlement',
      'record-organization-deletion-scheduled',
      'record-organization-deletion-cancelled',
      'erase-deleted-organization',
    ]) {
      expect(
        brokerAccepts(
          storage,
          '--inbox-prefix',
          '_INBOX.storage',
          'consumer',
          'info',
          'EVENTS',
          `storage-service__${name}`,
        ),
      ).toBe(true);
    }
    expect(brokerAccepts(storage, 'pub', 'evt.intake.attachment-claimed.v1', 'refused')).toBe(
      false,
    );
    expect(brokerAccepts(storage, 'pub', 'evt.intake.attachment-released.v1', 'refused')).toBe(
      false,
    );
    expect(brokerAccepts(storage, 'pub', 'evt.user.avatar-changed.v1', 'refused')).toBe(false);
    expect(brokerAccepts(storage, 'pub', 'evt.organization.logo-changed.v1', 'refused')).toBe(
      false,
    );
    expect(brokerAccepts(storage, 'pub', 'evt.task.wiring-probe', 'refused')).toBe(false);
    expect(brokerAccepts(storage, 'pub', 'evt.subscription.changed.v1', 'refused')).toBe(false);
    expect(brokerAccepts({ NATS_USER: '', NATS_PASSWORD: '' }, 'pub', 'evt.file.x', 'x')).toBe(
      false,
    );
  });

  it('stops being ready while NATS is down, and is ready again once it is back', async () => {
    compose('stop', 'nats');

    await vi.waitFor(
      async () => {
        const response = await request(service().getHttpServer()).get('/health/ready');
        expect(response.status).toBe(503);
        expect(response.body).toMatchObject({
          status: 'error',
          info: { postgres: { status: 'up' } },
          error: { nats: { status: 'down' } },
        });
      },
      { timeout: 10_000, interval: 250 },
    );

    compose('start', 'nats');

    await vi.waitFor(
      async () => {
        const response = await request(service().getHttpServer()).get('/health/ready');
        expect(response.status).toBe(200);
      },
      { timeout: 30_000, interval: 500 },
    );
  });

  it('requeues hidden current and legacy Intake staging keys without touching retained candidates', async () => {
    const system = service().get<SystemTransactionRunner>(SystemTransactionRunner);
    const worker = new DrizzleIntakeAttachmentReconciliation(system);
    const publicationId = randomUUID();
    const attachmentId = randomUUID();
    const transientKey = 'intake/019a7003-4d5e-7f6a-8b9c-0d1e2f3a4b41';
    const legacyKey = 'intake/019a7003-4d5e-7f6a-8b9c-0d1e2f3a4b42';
    const preservedKey = `org/${atelierNordId}/019a7003-4d5e-7f6a-8b9c-0d1e2f3a4b43`;
    await system.run(async ({ client }) => {
      await client.query(
        `insert into intake_attachments (organization_id, publication_id, id, status, decided_at)
         values ($1, $2, $3, 'released', now())`,
        [atelierNordId, publicationId, attachmentId],
      );
      for (const [objectKey, retention] of [
        [transientKey, 'transient'],
        [legacyKey, 'preserve'],
        [preservedKey, 'preserve'],
      ]) {
        await client.query(
          `insert into intake_attachment_candidates
           (organization_id, publication_id, attachment_id, object_key, status, retention, cleanup_after)
           values ($1, $2, $3, $4, 'cleaned', $5, now())`,
          [atelierNordId, publicationId, attachmentId, objectKey, retention],
        );
      }
    });
    try {
      const lease = await worker.acquire();
      if (lease === null) throw new Error('The intake reconciliation lease was not acquired.');
      expect(
        await worker.complete(lease.id, {
          objects: [
            { objectKey: transientKey, transientOnly: true },
            { objectKey: legacyKey, transientOnly: true },
            { objectKey: preservedKey, transientOnly: true },
          ],
          next: null,
        }),
      ).toBe(2);
      const rows = await system.run(({ client }) =>
        client.query(
          'select object_key, status, retention from intake_attachment_candidates where organization_id = $1 and publication_id = $2',
          [atelierNordId, publicationId],
        ),
      );
      expect(rows.rows).toEqual(
        expect.arrayContaining([
          { object_key: transientKey, status: 'fenced', retention: 'transient' },
          { object_key: legacyKey, status: 'fenced', retention: 'transient' },
          { object_key: preservedKey, status: 'cleaned', retention: 'preserve' },
        ]),
      );
    } finally {
      await system.run(async ({ client }) => {
        await client.query(
          'delete from intake_attachment_candidates where organization_id = $1 and publication_id = $2',
          [atelierNordId, publicationId],
        );
        await client.query(
          'delete from intake_attachments where organization_id = $1 and publication_id = $2',
          [atelierNordId, publicationId],
        );
        await client.query("delete from attachment_reconciliation_cursors where scope = 'intake'");
      });
    }
  });

  it('requeues only previously cleaned keys and advances the cursor under one live lease', async () => {
    const system = service().get<SystemTransactionRunner>(SystemTransactionRunner);
    const tenant = service().get(TenantTransactionRunner);
    const worker = new DrizzleAttachmentReconciliation(system);
    const peer = new DrizzleAttachmentReconciliation(system);
    const taskKey = 'REC-810';
    const known = `org/${atelierNordId}/019a7003-4d5e-7f6a-8b9c-0d1e2f3a4b11`;
    const elected = `org/${atelierNordId}/019a7003-4d5e-7f6a-8b9c-0d1e2f3a4b12`;
    const foreign = `org/${otherOrganizationId}/019a7003-4d5e-7f6a-8b9c-0d1e2f3a4b13`;
    const unknown = `org/${atelierNordId}/019a7003-4d5e-7f6a-8b9c-0d1e2f3a4b14`;
    const historical = `org/${atelierNordId}/019a7003-4d5e-7f6a-8b9c-0d1e2f3a4b15`;
    const protectedHistory = `org/${atelierNordId}/019a7003-4d5e-7f6a-8b9c-0d1e2f3a4b16`;
    const legacyStaging = `org/${atelierNordId}/019a7003-4d5e-7f6a-8b9c-0d1e2f3a4b17`;
    const otherFileKey = `org/${atelierNordId}/019a7003-4d5e-7f6a-8b9c-0d1e2f3a4b18`;
    const inventory = {
      objects: [
        ...[known, elected, foreign, unknown].map((objectKey) => ({
          organizationId: atelierNordId,
          objectKey,
        })),
        { organizationId: atelierNordId, objectKey: historical, transientOnly: true as const },
        { organizationId: atelierNordId, objectKey: legacyStaging, transientOnly: true as const },
        {
          organizationId: atelierNordId,
          objectKey: protectedHistory,
          transientOnly: true as const,
        },
      ],
      next: 'next-page',
    };

    await system.run(async ({ client }) => {
      for (const row of [
        { key: known, organizationId: atelierNordId, status: 'cleaned' },
        { key: elected, organizationId: atelierNordId, status: 'elected' },
        { key: foreign, organizationId: otherOrganizationId, status: 'cleaned' },
        { key: historical, organizationId: atelierNordId, status: 'cleaned' },
        { key: protectedHistory, organizationId: atelierNordId, status: 'cleaned' },
        { key: legacyStaging, organizationId: atelierNordId, status: 'cleaned' },
      ]) {
        const id = randomUUID();
        await client.query(
          `insert into attachments
             (organization_id, id, task_key, author_user_id, object_key, staging_object_key,
              file_name, content_type, size_bytes, status, version, reserved_at, expires_at)
           values ($1, $2, $3, $4, $5, $6, 'sprint-14.png', 'image/png', 1, 'deleted', 1,
                   clock_timestamp() - interval '2 hours', clock_timestamp() - interval '1 hour')`,
          [
            row.organizationId,
            id,
            taskKey,
            camilleMartinId,
            row.key === legacyStaging ? otherFileKey : row.key,
            row.key,
          ],
        );
        await client.query(
          `insert into attachment_candidates
             (organization_id, attachment_id, object_key, status, cleanup_after, cleanup_generation)
           values ($1, $2, $3, $4, clock_timestamp(), 4)`,
          [row.organizationId, id, row.key, row.status],
        );
        if (row.key === historical) {
          await client.query(
            'update attachment_candidates set retention = $1 where organization_id = $2 and object_key = $3',
            ['transient', row.organizationId, row.key],
          );
        }
      }
    });

    const removeFixtures = async (): Promise<void> => {
      await system.run(async ({ client }) => {
        await client.query('delete from attachment_candidates where object_key = any($1::text[])', [
          [known, elected, foreign, historical, protectedHistory, legacyStaging],
        ]);
        await client.query(
          'delete from attachments where organization_id = any($1::uuid[]) and task_key = $2',
          [[atelierNordId, otherOrganizationId], taskKey],
        );
        await client.query("delete from attachment_reconciliation_cursors where scope = 'objects'");
      });
    };

    try {
      const claims = await Promise.all([worker.acquire(), peer.acquire()]);
      const active = claims.find((claim) => claim !== null);
      expect(claims.filter((claim) => claim !== null)).toHaveLength(1);
      if (active === undefined) throw new Error('The reconciliation lease was not acquired.');
      expect(active.continuation).toBeNull();

      const privateRows = await runWithOrganizationContext(memberOf(atelierNordId), () =>
        tenant.run(({ client }) =>
          client.query('select scope from attachment_reconciliation_cursors'),
        ),
      );
      expect(privateRows.rows).toEqual([]);
      await system.run(async ({ client }) => {
        await client.query(
          "update attachment_reconciliation_cursors set leased_until = clock_timestamp() - interval '1 second' where lease_id = $1",
          [active.id],
        );
      });
      const replacement = await peer.acquire();
      if (replacement === null)
        throw new Error('The expired reconciliation lease was not recovered.');
      expect(replacement.id).not.toBe(active.id);
      expect(await worker.complete(active.id, inventory)).toBeNull();
      await worker.release(active.id);
      expect(await worker.acquire()).toBeNull();

      await expect(
        system.run(async () => {
          expect(await peer.complete(replacement.id, inventory)).toBe(3);
          throw new Error('Reconciliation fixture rolled back.');
        }),
      ).rejects.toThrow('Reconciliation fixture rolled back.');
      expect(await worker.acquire()).toBeNull();

      await system.run(async ({ client }) => {
        const rolledBack = await client.query(
          'select status, cleanup_generation from attachment_candidates where organization_id = $1 and object_key = $2',
          [atelierNordId, known],
        );
        expect(rolledBack.rows).toEqual([{ status: 'cleaned', cleanup_generation: 4 }]);
        expect(await peer.complete(replacement.id, inventory)).toBe(3);
        const rows = await client.query(
          'select object_key, status, cleanup_generation, retention from attachment_candidates where object_key = any($1::text[])',
          [[known, elected, foreign, unknown, historical, protectedHistory, legacyStaging]],
        );
        expect(rows.rows).toHaveLength(6);
        expect(rows.rows).toEqual(
          expect.arrayContaining([
            { object_key: known, status: 'fenced', cleanup_generation: 5, retention: 'preserve' },
            {
              object_key: elected,
              status: 'elected',
              cleanup_generation: 4,
              retention: 'preserve',
            },
            {
              object_key: foreign,
              status: 'cleaned',
              cleanup_generation: 4,
              retention: 'preserve',
            },
            {
              object_key: historical,
              status: 'fenced',
              cleanup_generation: 5,
              retention: 'transient',
            },
            {
              object_key: protectedHistory,
              status: 'cleaned',
              cleanup_generation: 4,
              retention: 'preserve',
            },
            {
              object_key: legacyStaging,
              status: 'fenced',
              cleanup_generation: 5,
              retention: 'transient',
            },
          ]),
        );
        await client.query(
          'delete from attachment_candidates where organization_id = $1 and object_key = $2',
          [atelierNordId, known],
        );
      });
      const next = await worker.acquire();
      if (next === null) throw new Error('The completed reconciliation lease was not released.');
      expect(next.continuation).toBe('next-page');
      expect(await worker.complete(next.id, { objects: [], next: null })).toBe(0);
      expect(await peer.acquire()).toMatchObject({ continuation: null });
    } finally {
      await removeFixtures();
    }
  });

  it('exports and resolves attachment Search projections with a tenant-scoped high-water mark', async () => {
    const tenant: TenantTransactionRunner = service().get(TenantTransactionRunner);
    const reader: DrizzleAttachmentSearchProjectionReader = service().get(
      DrizzleAttachmentSearchProjectionReader,
    );
    const organizationId = '019a7004-3b2c-7d4e-8f5a-6b7c8d9e1001';
    const foreignOrganizationId = '019a7004-3b2c-7d4e-8f5a-6b7c8d9e1002';
    const first = '019a7004-3b2c-7d4e-8f5a-6b7c8d9e1011';
    const revoked = '019a7004-3b2c-7d4e-8f5a-6b7c8d9e1012';
    const upper = '019a7004-3b2c-7d4e-8f5a-6b7c8d9e1013';
    const pending = '019a7004-3b2c-7d4e-8f5a-6b7c8d9e1014';
    const deleted = '019a7004-3b2c-7d4e-8f5a-6b7c8d9e1015';
    const discarded = '019a7004-3b2c-7d4e-8f5a-6b7c8d9e1016';
    const unknown = '019a7004-3b2c-7d4e-8f5a-6b7c8d9e1017';
    const added = '019a7004-3b2c-7d4e-8f5a-6b7c8d9e1018';
    const foreign = '019a7004-3b2c-7d4e-8f5a-6b7c8d9e1019';
    const timestamp = new Date('2026-11-20T08:00:00.000Z');
    const expiresAt = new Date(Date.now() + 60 * 60 * 1_000);
    const asSearch = <T>(id: string, work: () => Promise<T>): Promise<T> =>
      runWithOrganizationContext(
        {
          organizationId: id,
          actor: { type: 'system', id: 'search-service' },
          role: null,
          scopes: [],
        },
        work,
      );
    const file = (
      id: string,
      taskKey: string,
      status: 'ready' | 'pending' | 'deleted',
      wasReady: boolean,
      owner = organizationId,
    ): typeof attachments.$inferInsert => ({
      organizationId: owner,
      id,
      taskKey,
      fileName: 'fixture.pdf',
      objectKey: `org/${owner}/${id}`,
      stagingObjectKey: `org/${owner}/stage-${id}`,
      contentType: 'application/pdf',
      sizeBytes: 128,
      status,
      version: Number(wasReady) + Number(status === 'deleted'),
      reservedAt: timestamp,
      expiresAt,
      uploadedAt: wasReady ? timestamp : null,
      deletedAt: status === 'deleted' ? timestamp : null,
      electedObjectKey: wasReady ? `org/${owner}/winner-${id}` : null,
    });
    const purgeTask = (owner: string, taskKey: string): Promise<unknown> =>
      asSearch(owner, () =>
        tenant.run(({ db }) =>
          db.insert(attachmentTaskTombstones).values({
            organizationId: owner,
            taskKey,
            purgedAt: timestamp,
            purgeActorType: 'system',
            purgeActorId: 'task-service',
            cleanupPending: true,
          }),
        ),
      );
    const project = (fileId: string, taskKey: string) => ({
      fileId,
      taskKey,
      fileName: 'fixture.pdf',
      version: 1,
    });

    try {
      await asSearch(organizationId, () =>
        tenant.run(({ db }) =>
          db
            .insert(attachments)
            .values([
              file(upper, 'CAD-703', 'ready', true),
              file(revoked, 'CAD-702', 'ready', true),
              file(first, 'CAD-701', 'ready', true),
              file(pending, 'CAD-705', 'pending', false),
              file(deleted, 'CAD-706', 'deleted', true),
              file(discarded, 'CAD-707', 'deleted', false),
            ]),
        ),
      );
      await asSearch(foreignOrganizationId, () =>
        tenant.run(({ db }) =>
          db
            .insert(attachments)
            .values(file(foreign, 'CAD-709', 'ready', true, foreignOrganizationId)),
        ),
      );
      await purgeTask(foreignOrganizationId, 'CAD-703');

      const page = await asSearch(organizationId, () =>
        reader.list({ organizationId, position: null, limit: 1 }),
      );
      expect(page).toEqual({
        items: [project(first, 'CAD-701')],
        nextPosition: { upperFileId: upper, afterFileId: first },
      });

      await purgeTask(organizationId, 'CAD-702');
      await asSearch(organizationId, () =>
        tenant.run(({ db }) =>
          db.insert(attachments).values(file(added, 'CAD-708', 'ready', true)),
        ),
      );

      await expect(
        asSearch(organizationId, () =>
          reader.list({ organizationId, position: page.nextPosition, limit: 1 }),
        ),
      ).resolves.toEqual({ items: [project(upper, 'CAD-703')], nextPosition: null });
      await expect(
        asSearch(organizationId, () => reader.list({ organizationId, position: null, limit: 100 })),
      ).resolves.toEqual({
        items: [project(first, 'CAD-701'), project(upper, 'CAD-703'), project(added, 'CAD-708')],
        nextPosition: null,
      });
      await expect(
        asSearch(organizationId, () =>
          reader.resolve(organizationId, [
            deleted,
            foreign,
            upper,
            revoked,
            pending,
            discarded,
            unknown,
          ]),
        ),
      ).resolves.toEqual([
        { status: 'absent', fileId: deleted, version: 2 },
        { status: 'absent', fileId: foreign, version: null },
        { status: 'present', projection: project(upper, 'CAD-703') },
        { status: 'absent', fileId: revoked, version: null },
        { status: 'absent', fileId: pending, version: null },
        { status: 'absent', fileId: discarded, version: 1 },
        { status: 'absent', fileId: unknown, version: null },
      ]);
      await expect(
        asSearch(foreignOrganizationId, () => reader.resolve(organizationId, [first])),
      ).rejects.toThrow('Attachment Search tenant mismatch.');
    } finally {
      for (const id of [organizationId, foreignOrganizationId]) {
        await asSearch(id, () =>
          tenant.run(async ({ db }) => {
            await db.delete(attachments).where(eq(attachments.organizationId, id));
            await db
              .delete(attachmentTaskTombstones)
              .where(eq(attachmentTaskTombstones.organizationId, id));
          }),
        );
      }
    }
  });

  it('exports bounded Billing usage across tombstones, task purge and tenants', async () => {
    const tenant: TenantTransactionRunner = service().get(TenantTransactionRunner);
    const reader = new DrizzleBillingAttachmentUsageReader(tenant);
    const organizationId = '019a7004-3b2c-7d4e-8f5a-6b7c8d9e1101';
    const foreignOrganizationId = '019a7004-3b2c-7d4e-8f5a-6b7c8d9e1102';
    const first = '019a7004-3b2c-7d4e-8f5a-6b7c8d9e1111';
    const removed = '019a7004-3b2c-7d4e-8f5a-6b7c8d9e1112';
    const upper = '019a7004-3b2c-7d4e-8f5a-6b7c8d9e1113';
    const pending = '019a7004-3b2c-7d4e-8f5a-6b7c8d9e1114';
    const discarded = '019a7004-3b2c-7d4e-8f5a-6b7c8d9e1115';
    const added = '019a7004-3b2c-7d4e-8f5a-6b7c8d9e1116';
    const foreign = '019a7004-3b2c-7d4e-8f5a-6b7c8d9e1117';
    const timestamp = new Date('2026-11-20T08:00:00.000Z');
    const asBilling = <T>(id: string, work: () => Promise<T>): Promise<T> =>
      runWithOrganizationContext(
        {
          organizationId: id,
          actor: { type: 'system', id: 'billing-service' },
          role: null,
          scopes: [],
        },
        work,
      );
    const file = (
      id: string,
      status: 'ready' | 'pending' | 'deleted',
      wasReady: boolean,
      owner = organizationId,
    ): typeof attachments.$inferInsert => ({
      organizationId: owner,
      id,
      taskKey: 'CAD-711',
      fileName: 'fixture.pdf',
      objectKey: `org/${owner}/${id}`,
      stagingObjectKey: `org/${owner}/stage-${id}`,
      contentType: 'application/pdf',
      sizeBytes: 128,
      status,
      scanStatus: wasReady ? 'verified' : 'pending',
      version: status === 'deleted' ? 2 : 1,
      reservedAt: timestamp,
      expiresAt: new Date('2026-11-20T09:00:00.000Z'),
      uploadedAt: wasReady ? timestamp : null,
      deletedAt: status === 'deleted' ? timestamp : null,
    });

    try {
      await asBilling(organizationId, () =>
        tenant.run(async ({ db }) => {
          await db
            .insert(attachments)
            .values([
              file(first, 'ready', true),
              file(removed, 'ready', true),
              file(upper, 'deleted', true),
              file(pending, 'pending', false),
              file(discarded, 'deleted', false),
            ]);
          await db.insert(attachmentTaskTombstones).values({
            organizationId,
            taskKey: 'CAD-711',
            purgedAt: timestamp,
            purgeActorType: 'system',
            purgeActorId: 'task-service',
            cleanupPending: true,
          });
        }),
      );
      await asBilling(foreignOrganizationId, () =>
        tenant.run(({ db }) =>
          db.insert(attachments).values(file(foreign, 'ready', true, foreignOrganizationId)),
        ),
      );

      expect(await asBilling(organizationId, () => reader.read(organizationId, null, 1))).toEqual({
        upperId: upper,
        items: [{ fileId: first, version: 1, state: 'ready', sizeBytes: 128 }],
      });
      await asBilling(organizationId, () =>
        tenant.run(async ({ db }) => {
          await db
            .update(attachments)
            .set({ status: 'deleted', version: 2, deletedAt: timestamp })
            .where(
              and(eq(attachments.organizationId, organizationId), eq(attachments.id, removed)),
            );
          await db.insert(attachments).values(file(added, 'ready', true));
        }),
      );
      expect(
        await asBilling(organizationId, () =>
          reader.read(organizationId, { upperId: upper, afterId: first }, 101),
        ),
      ).toEqual({
        upperId: upper,
        items: [
          { fileId: removed, version: 2, state: 'deleted' },
          { fileId: upper, version: 2, state: 'deleted' },
        ],
      });
      expect(await asBilling(organizationId, () => reader.read(organizationId, null, 101))).toEqual(
        {
          upperId: added,
          items: [
            { fileId: first, version: 1, state: 'ready', sizeBytes: 128 },
            { fileId: removed, version: 2, state: 'deleted' },
            { fileId: upper, version: 2, state: 'deleted' },
            { fileId: added, version: 1, state: 'ready', sizeBytes: 128 },
          ],
        },
      );
      await expect(
        asBilling(foreignOrganizationId, () => reader.read(organizationId, null, 1)),
      ).rejects.toThrow('Billing attachment usage tenant mismatch.');
      await expect(
        asBilling(organizationId, () => reader.read(organizationId, null, 102)),
      ).rejects.toThrow('The Billing attachment usage page exceeds its bound.');
    } finally {
      for (const id of [organizationId, foreignOrganizationId]) {
        await asBilling(id, () =>
          tenant.run(async ({ db }) => {
            await db.delete(attachments).where(eq(attachments.organizationId, id));
            await db
              .delete(attachmentTaskTombstones)
              .where(eq(attachmentTaskTombstones.organizationId, id));
          }),
        );
      }
    }
  });

  it('stops being ready when its database is down', async () => {
    compose('stop', 'postgres');

    const response = await request(service().getHttpServer()).get('/health/ready');

    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({
      status: 'error',
      error: { postgres: { status: 'down' } },
    });
  });

  it('answers 503 on readiness and 200 on liveness as soon as it shuts down', async () => {
    const running = service();
    const closing = running.close();

    await vi.waitFor(
      async () => {
        const response = await request(running.getHttpServer()).get('/health/ready');
        expect(response.status).toBe(503);
        expect(response.body).toMatchObject({
          error: { shutdown: { status: 'down', message: 'shutting down' } },
        });
      },
      { timeout: 5_000, interval: 50 },
    );
    const live = await request(running.getHttpServer()).get('/health/live');
    expect(live.status).toBe(200);

    releaseShutdown();
    await closing;
    app = undefined;
  });
});
