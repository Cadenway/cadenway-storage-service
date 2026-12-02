import {
  baseConfigShape,
  internalTokenSignerConfigShape,
  internalTokenVerifierConfigShape,
} from '@cadenway/nest-common';
import type {
  BaseConfig,
  InternalTokenSignerConfig,
  InternalTokenVerifierConfig,
} from '@cadenway/nest-common';
import { databaseConfigShape } from '@cadenway/nest-common/database';
import type { DatabaseConfig } from '@cadenway/nest-common/database';
import { messagingConfigShape } from '@cadenway/nest-messaging';
import type { MessagingConfig } from '@cadenway/nest-messaging';
import { z } from 'zod';

import { uploadReceiptKeyringSchema } from './upload-receipt-keyring.js';

/** Browser POST target when the local one-shot relay is enabled. */
export const uploadTransferPath = '/internal/v1/upload-transfers';

const storageEndpoint = z
  .url({ protocol: /^https?$/u, error: 'Expected an HTTP or HTTPS object storage endpoint.' })
  .refine((value) => {
    const url = URL.parse(value);
    return url !== null && !url.username && !url.password && !url.search && !url.hash;
  }, 'Object storage endpoints cannot contain credentials, queries or fragments.');

const storageValue = z
  .string()
  .refine((value) => value.trim().length > 0, 'Expected a non-empty object storage setting.');

const localUploadTransferUrl = storageEndpoint.refine((value) => {
  const url = URL.parse(value);
  return (
    url !== null &&
    (url.hostname === '127.0.0.1' ||
      url.hostname === '[::1]' ||
      url.hostname === 'localhost' ||
      url.hostname.endsWith('.localhost')) &&
    url.pathname === uploadTransferPath
  );
}, 'Expected the local upload transfer endpoint.');

const objectStorageInput = z.object({
  S3_ENDPOINT: storageEndpoint,
  S3_PUBLIC_ENDPOINT: storageEndpoint,
  S3_REGION: storageValue,
  S3_BUCKET: storageValue,
  S3_ACCESS_KEY_ID: storageValue,
  S3_SECRET_ACCESS_KEY: storageValue,
  S3_FORCE_PATH_STYLE: z.enum(['true', 'false']).optional(),
  S3_ERASE_TRANSIENT_VERSIONS: z.enum(['true', 'false']).optional(),
  STORAGE_UPLOAD_TRANSFER_MODE: z.enum(['presigned-post', 'local-one-shot']).optional(),
  STORAGE_UPLOAD_TRANSFER_URL: z.preprocess(
    (value) => (value === '' ? undefined : value),
    localUploadTransferUrl.optional(),
  ),
  STORAGE_UPLOAD_RECEIPT_KEYS: z.string(),
});

const optionalObjectStorage = objectStorageInput.partial().transform((input, context) => {
  const provided: unknown[] = Object.values(input);
  if (provided.every((value) => value === undefined)) return {};

  const result = objectStorageInput.safeParse(input);
  if (!result.success) {
    for (const { path, message } of result.error.issues) {
      context.addIssue({ code: 'custom', path, message });
    }
    return z.NEVER;
  }

  const mode = result.data.STORAGE_UPLOAD_TRANSFER_MODE ?? 'presigned-post';
  const transferUrl = result.data.STORAGE_UPLOAD_TRANSFER_URL;
  if ((mode === 'local-one-shot') !== (transferUrl !== undefined)) {
    context.addIssue({
      code: 'custom',
      path: ['STORAGE_UPLOAD_TRANSFER_URL'],
      message:
        mode === 'local-one-shot'
          ? 'Set the loopback transfer URL in local-one-shot mode.'
          : 'Set STORAGE_UPLOAD_TRANSFER_MODE to local-one-shot to use a transfer URL.',
    });
    return z.NEVER;
  }
  const uploadTransfer =
    transferUrl === undefined
      ? ({ mode: 'presigned-post' } as const)
      : ({ mode: 'local-one-shot', url: transferUrl } as const);

  const receiptKeys = uploadReceiptKeyringSchema.safeParse(result.data.STORAGE_UPLOAD_RECEIPT_KEYS);
  if (!receiptKeys.success) {
    for (const { message } of receiptKeys.error.issues) {
      context.addIssue({ code: 'custom', path: ['STORAGE_UPLOAD_RECEIPT_KEYS'], message });
    }
    return z.NEVER;
  }

  return {
    objectStorage: Object.freeze({
      endpoint: result.data.S3_ENDPOINT,
      publicEndpoint: result.data.S3_PUBLIC_ENDPOINT,
      region: result.data.S3_REGION,
      bucket: result.data.S3_BUCKET,
      accessKeyId: result.data.S3_ACCESS_KEY_ID,
      secretAccessKey: result.data.S3_SECRET_ACCESS_KEY,
      forcePathStyle: result.data.S3_FORCE_PATH_STYLE === 'true',
      eraseTransientVersions: result.data.S3_ERASE_TRANSIENT_VERSIONS === 'true',
      uploadTransfer: Object.freeze(uploadTransfer),
      receiptKeys: receiptKeys.data,
    }),
  };
});

const optionalProjectionCursorSecret = z
  .string()
  .optional()
  .transform((value) => (value === '' ? undefined : value))
  .refine((value) => {
    if (value === undefined) return true;
    if (value.length !== 43) return false;
    const key = Buffer.from(value, 'base64url');
    return key.length === 32 && key.toString('base64url') === value;
  }, 'Expected 32 bytes encoded as canonical unpadded base64url.');

/**
 * Type AppConfig
 *
 * @description
 * Variables the running service reads, validated when the application is created: by `loadConfig`
 * in `main.ts` for the options of `createApplication`, and by `ConfigModule` for the providers that
 * inject `CONFIG`.
 *
 * - `NODE_ENV`, `PORT`, `LOG_LEVEL`, `LOG_PRETTY`: `baseConfigShape` of `@cadenway/nest-common`;
 *   `PORT` is required, the others default to `production`, `info` and `false`.
 * - `DATABASE_URL`: the application role of this service's own database (`storage_app`), subject to
 *   row-level security and holding no DDL right.
 * - `DATABASE_TRANSACTION_MAX_ATTEMPTS`: total attempts for an outer PostgreSQL transaction.
 *   Defaults to 3. Set it to 1 to disable automatic retries.
 * - `NATS_URL`, `NATS_USER`, `NATS_PASSWORD`: `messagingConfigShape` of `@cadenway/nest-messaging`.
 *   `NATS_URL` is required; the user (`storage`) and its password are optional for the kit, which
 *   accepts an anonymous local broker, but every broker of Cadenway refuses a connection without
 *   them.
 * - `INTERNAL_TOKEN_AUDIENCE` and `INTERNAL_TOKEN_TRUSTED_ISSUERS`: the `aud` this service accepts
 *   and the public keys of the backends allowed to call it.
 * - `SEARCH_SERVICE_INTERNAL_TOKEN_PUBLIC_JWKS`, `BILLING_SERVICE_INTERNAL_TOKEN_PUBLIC_JWKS` and
 *   `TASK_SERVICE_INTERNAL_TOKEN_PUBLIC_JWKS`: optional comma-separated public Ed25519 JWKs for issuers
 *   absent from the explicit trust map. Task-service reads and deletes the import sources.
 * - `SEARCH_PROJECTION_CURSOR_SECRET` and `BILLING_PROJECTION_CURSOR_SECRET`: separate optional
 *   service keys for authenticating export cursors across replicas.
 * - `STORAGE_ENTITLEMENT_RECONCILIATION_ENABLED`: schedules the reconciliation of the byte
 *   entitlements with Billing's signed `getBillingEntitlementInternal`. Defaults to false; when true,
 *   `BILLING_SERVICE_URL` and `STORAGE_SERVICE_INTERNAL_TOKEN_PRIVATE_JWK` (the Ed25519 private JWK
 *   that signs as `storage-service`, whose public key Billing must trust) are required.
 * - `STORAGE_ORGANIZATION_DELETION_ENABLED`: consumes the deletion events of organization-service,
 *   erases the data of the organizations deleted for good and recovers missed deletions from its
 *   signed `listDeletedOrganizationsInternal`. Defaults to false; when true,
 *   `ORGANIZATION_SERVICE_URL` and `STORAGE_SERVICE_INTERNAL_TOKEN_PRIVATE_JWK` (whose public key
 *   organization-service must trust for the issuer `storage-service`) are required.
 * - `STORAGE_IMPORTS_ENABLED`: serves the import-source routes (signed transfer for the gateway, read
 *   and deletion for task-service). Defaults to false, when they answer `503 storage.unavailable`;
 *   when true, object storage must be configured and the merged trust map must include the
 *   `task-service` issuer, and the first signing verifies the erasure permissions (see
 *   `.env.example`).
 *   The cleanup of import sources runs whenever object storage is configured.
 *
 * - `S3_*`: internal and browser-facing endpoints, bucket, region and credentials are required
 *   together with `STORAGE_UPLOAD_RECEIPT_KEYS` when object storage is configured.
 *   `S3_FORCE_PATH_STYLE` and `S3_ERASE_TRANSIENT_VERSIONS` default to false. Enable transient
 *   version erasure for a versioned object bucket with version-list and version-delete access.
 *   `STORAGE_UPLOAD_TRANSFER_MODE` selects provider-signed forms (`presigned-post`, default)
 *   or the local one-shot relay (`local-one-shot`, requires `STORAGE_UPLOAD_TRANSFER_URL`).
 *   Without any storage settings, the service runs with signed transfers unavailable.
 *
 * `OTEL_EXPORTER_OTLP_ENDPOINT` is read by `telemetry.ts` before the application exists.
 */
export type AppConfig = BaseConfig &
  DatabaseConfig &
  MessagingConfig &
  InternalTokenVerifierConfig &
  z.output<typeof optionalObjectStorage> & {
    readonly SEARCH_PROJECTION_CURSOR_SECRET?: string;
    readonly BILLING_PROJECTION_CURSOR_SECRET?: string;
    readonly STORAGE_BYTE_QUOTA_ENABLED: boolean;
    readonly STORAGE_BILLING_ENTITLEMENTS_ENABLED: boolean;
    readonly STORAGE_ENTITLEMENT_RECONCILIATION_ENABLED: boolean;
    readonly BILLING_SERVICE_URL?: string;
    readonly STORAGE_ORGANIZATION_DELETION_ENABLED: boolean;
    readonly STORAGE_IMPORTS_ENABLED: boolean;
    readonly ORGANIZATION_SERVICE_URL?: string;
    readonly STORAGE_SERVICE_INTERNAL_TOKEN_PRIVATE_JWK?: InternalTokenSignerConfig['INTERNAL_TOKEN_PRIVATE_JWK'];
  };

/** Reads an empty variable as an absent one. */
function emptyAsAbsent(value: unknown): unknown {
  return value === '' ? undefined : value;
}

/**
 * Constant appConfigSchema
 *
 * @description
 * Zod schema of `AppConfig`, composed from the shapes of `@cadenway/nest-common` and
 * `@cadenway/nest-messaging` so the names, defaults and validation stay those of the kit. A missing
 * or invalid variable makes `loadConfig` throw a `ConfigError` that names it without printing its
 * value.
 *
 * @type {z.ZodType<AppConfig>}
 */
export const appConfigSchema: z.ZodType<AppConfig> = z
  .intersection(
    z.object({
      ...baseConfigShape,
      ...databaseConfigShape,
      ...messagingConfigShape,
      ...internalTokenVerifierConfigShape,
      SEARCH_SERVICE_INTERNAL_TOKEN_PUBLIC_JWKS: z.string().trim().optional(),
      BILLING_SERVICE_INTERNAL_TOKEN_PUBLIC_JWKS: z.string().trim().optional(),
      TASK_SERVICE_INTERNAL_TOKEN_PUBLIC_JWKS: z.string().trim().optional(),
      SEARCH_PROJECTION_CURSOR_SECRET: optionalProjectionCursorSecret,
      BILLING_PROJECTION_CURSOR_SECRET: optionalProjectionCursorSecret,
      STORAGE_BYTE_QUOTA_ENABLED: z
        .enum(['true', 'false'])
        .default('false')
        .transform((value) => value === 'true'),
      STORAGE_BILLING_ENTITLEMENTS_ENABLED: z
        .enum(['true', 'false'])
        .default('false')
        .transform((value) => value === 'true'),
      STORAGE_ENTITLEMENT_RECONCILIATION_ENABLED: z
        .enum(['true', 'false'])
        .default('false')
        .transform((value) => value === 'true'),
      STORAGE_ORGANIZATION_DELETION_ENABLED: z
        .enum(['true', 'false'])
        .default('false')
        .transform((value) => value === 'true'),
      STORAGE_IMPORTS_ENABLED: z
        .enum(['true', 'false'])
        .default('false')
        .transform((value) => value === 'true'),
      // Compose passes an unset variable as an empty one (`:-`): both read as absent.
      BILLING_SERVICE_URL: z.preprocess(emptyAsAbsent, z.url({ protocol: /^https?$/u }).optional()),
      ORGANIZATION_SERVICE_URL: z.preprocess(
        emptyAsAbsent,
        z.url({ protocol: /^https?$/u }).optional(),
      ),
      STORAGE_SERVICE_INTERNAL_TOKEN_PRIVATE_JWK: z.preprocess(
        emptyAsAbsent,
        internalTokenSignerConfigShape.INTERNAL_TOKEN_PRIVATE_JWK.optional(),
      ),
    }),
    optionalObjectStorage,
  )
  .transform(
    (
      {
        SEARCH_SERVICE_INTERNAL_TOKEN_PUBLIC_JWKS: searchKeys,
        BILLING_SERVICE_INTERNAL_TOKEN_PUBLIC_JWKS: billingKeys,
        TASK_SERVICE_INTERNAL_TOKEN_PUBLIC_JWKS: taskKeys,
        SEARCH_PROJECTION_CURSOR_SECRET: searchCursorSecret,
        BILLING_PROJECTION_CURSOR_SECRET: billingCursorSecret,
        ...config
      },
      context,
    ): AppConfig => {
      if (
        config.STORAGE_ENTITLEMENT_RECONCILIATION_ENABLED &&
        (config.BILLING_SERVICE_URL === undefined ||
          config.STORAGE_SERVICE_INTERNAL_TOKEN_PRIVATE_JWK === undefined)
      ) {
        context.addIssue({
          code: 'custom',
          path: ['STORAGE_ENTITLEMENT_RECONCILIATION_ENABLED'],
          message:
            'Configure BILLING_SERVICE_URL and STORAGE_SERVICE_INTERNAL_TOKEN_PRIVATE_JWK with the reconciliation.',
        });
        return z.NEVER;
      }
      if (
        config.STORAGE_ORGANIZATION_DELETION_ENABLED &&
        (config.ORGANIZATION_SERVICE_URL === undefined ||
          config.STORAGE_SERVICE_INTERNAL_TOKEN_PRIVATE_JWK === undefined)
      ) {
        context.addIssue({
          code: 'custom',
          path: ['STORAGE_ORGANIZATION_DELETION_ENABLED'],
          message:
            'Configure ORGANIZATION_SERVICE_URL and STORAGE_SERVICE_INTERNAL_TOKEN_PRIVATE_JWK with the organization deletion.',
        });
        return z.NEVER;
      }
      const trustedIssuers = { ...config.INTERNAL_TOKEN_TRUSTED_ISSUERS };
      const fallbacks = [
        ['search-service', 'SEARCH_SERVICE_INTERNAL_TOKEN_PUBLIC_JWKS', searchKeys],
        ['billing-service', 'BILLING_SERVICE_INTERNAL_TOKEN_PUBLIC_JWKS', billingKeys],
        ['task-service', 'TASK_SERVICE_INTERNAL_TOKEN_PUBLIC_JWKS', taskKeys],
      ] as const;
      for (const [issuer, setting, value] of fallbacks) {
        if (!value || Object.hasOwn(trustedIssuers, issuer)) continue;
        try {
          const keys: unknown = JSON.parse(`[${value}]`);
          const fallback =
            internalTokenVerifierConfigShape.INTERNAL_TOKEN_TRUSTED_ISSUERS.safeParse(
              JSON.stringify({ [issuer]: keys }),
            );
          if (fallback.success) {
            Object.assign(trustedIssuers, fallback.data);
            continue;
          }
        } catch {
          // Report the setting without exposing its contents.
        }
        context.addIssue({
          code: 'custom',
          path: [setting],
          message: 'Expected comma-separated public Ed25519 JWKs.',
        });
        return z.NEVER;
      }

      if (config.STORAGE_IMPORTS_ENABLED && config.objectStorage === undefined) {
        context.addIssue({
          code: 'custom',
          path: ['STORAGE_IMPORTS_ENABLED'],
          message: 'Configure the object storage group with the import sources.',
        });
        return z.NEVER;
      }
      if (config.STORAGE_IMPORTS_ENABLED && !Object.hasOwn(trustedIssuers, 'task-service')) {
        context.addIssue({
          code: 'custom',
          path: ['STORAGE_IMPORTS_ENABLED'],
          message:
            'Trust the task-service issuer, in INTERNAL_TOKEN_TRUSTED_ISSUERS or TASK_SERVICE_INTERNAL_TOKEN_PUBLIC_JWKS, with the import sources.',
        });
        return z.NEVER;
      }

      return {
        ...config,
        INTERNAL_TOKEN_TRUSTED_ISSUERS: trustedIssuers,
        ...(searchCursorSecret === undefined
          ? {}
          : { SEARCH_PROJECTION_CURSOR_SECRET: searchCursorSecret }),
        ...(billingCursorSecret === undefined
          ? {}
          : { BILLING_PROJECTION_CURSOR_SECRET: billingCursorSecret }),
      };
    },
  );

/**
 * Interface MigrationConfig
 *
 * @description
 * Variable the one-off migration container reads (`node dist/migrate.js`). The running service
 * never reads it: only the migrator role may change the structure of the database.
 */
export interface MigrationConfig {
  // #region Properties
  /**
   * Property MIGRATION_DATABASE_URL
   *
   * @description
   * Connection string of the migrator role (`storage_migrator`), which owns the tables and runs the
   * DDL. A secret; cadenway-ops passes it from `STORAGE_SERVICE_MIGRATION_DATABASE_URL`.
   *
   * @type {string}
   * @readonly
   */
  readonly MIGRATION_DATABASE_URL: string;
  // #endregion
}

/**
 * Constant migrationConfigSchema
 *
 * @description
 * Zod schema of `MigrationConfig`: a `postgres://` or `postgresql://` URL, like `DATABASE_URL`.
 *
 * @type {z.ZodType<MigrationConfig>}
 */
export const migrationConfigSchema: z.ZodType<MigrationConfig> = z.object({
  MIGRATION_DATABASE_URL: z.url({
    protocol: /^postgres(?:ql)?$/u,
    error: 'Expected the postgres:// URL of the migrator role.',
  }),
});
