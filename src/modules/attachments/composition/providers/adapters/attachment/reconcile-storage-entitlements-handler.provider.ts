import { CONFIG, InternalHttpClient, InternalTokenSigner } from '@cadenway/nest-common';
import { SystemTransactionRunner } from '@cadenway/nest-common/database';
import { JobScheduler, JobWorkerRegistry } from '@cadenway/nest-jobs/runtime';
import type { FactoryProvider } from '@nestjs/common';

import type { AppConfig } from '../../../../../../config/app-config.js';
import { ApplyStorageEntitlement } from '../../../../application/use-cases/commands/attachment/apply-storage-entitlement/apply-storage-entitlement.use-case.js';
import { ReconcileStorageEntitlements } from '../../../../application/use-cases/commands/attachment/reconcile-storage-entitlements/reconcile-storage-entitlements.use-case.js';
import { HttpBillingEntitlements } from '../../../../infrastructure/adapters/billing/http-billing-entitlements.adapter.js';
import { DrizzleStorageEntitlementDirectory } from '../../../../infrastructure/persistence/drizzle/repositories/attachment/drizzle-storage-entitlement-directory.repository.js';
import { ReconcileStorageEntitlementsHandler } from '../../../../presentation/jobs/handlers/attachment/reconcile-storage-entitlements.handler.js';

/**
 * Builds the reconciliation with the client of Billing signed as `storage-service`, or `null` while
 * `STORAGE_ENTITLEMENT_RECONCILIATION_ENABLED` is off (the configuration then requires neither the
 * Billing URL nor the signing key).
 */
export const reconcileStorageEntitlementsProvider: FactoryProvider<ReconcileStorageEntitlements | null> =
  {
    provide: ReconcileStorageEntitlements,
    inject: [SystemTransactionRunner, ApplyStorageEntitlement, CONFIG],
    useFactory: async (
      system: SystemTransactionRunner,
      apply: ApplyStorageEntitlement,
      config: Readonly<AppConfig>,
    ): Promise<ReconcileStorageEntitlements | null> => {
      const baseUrl = config.BILLING_SERVICE_URL;
      const privateJwk = config.STORAGE_SERVICE_INTERNAL_TOKEN_PRIVATE_JWK;
      if (
        !config.STORAGE_ENTITLEMENT_RECONCILIATION_ENABLED ||
        baseUrl === undefined ||
        privateJwk === undefined
      ) {
        return null;
      }
      const client = new InternalHttpClient({
        service: 'billing-service',
        baseUrl,
        signer: await InternalTokenSigner.create({ issuer: 'storage-service', privateJwk }),
        callTimeoutMs: 2_000,
      });
      return new ReconcileStorageEntitlements(
        new DrizzleStorageEntitlementDirectory(system),
        new HttpBillingEntitlements(client),
        apply,
      );
    },
  };

/** Schedules the reconciliation on its system queue when it is built. */
export function reconcileStorageEntitlementsHandlerProvider(
  queue: string,
): FactoryProvider<ReconcileStorageEntitlementsHandler> {
  return {
    provide: ReconcileStorageEntitlementsHandler,
    inject: [JobWorkerRegistry, JobScheduler, ReconcileStorageEntitlements],
    useFactory: (
      workers: JobWorkerRegistry,
      scheduler: JobScheduler,
      reconcile: ReconcileStorageEntitlements | null,
    ): ReconcileStorageEntitlementsHandler =>
      new ReconcileStorageEntitlementsHandler(
        workers,
        scheduler,
        reconcile ?? {
          execute: () => Promise.reject(new Error('Storage entitlement reconciliation is off.')),
        },
        queue,
        reconcile !== null,
      ),
  };
}
