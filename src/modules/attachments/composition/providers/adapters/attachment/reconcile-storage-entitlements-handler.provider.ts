import { CONFIG, InternalHttpClient, InternalTokenSigner } from '@cadenway/nest-common';
import { SystemTransactionRunner } from '@cadenway/nest-common/database';
import { JobScheduler, JobWorkerRegistry } from '@cadenway/nest-jobs/runtime';
import type { FactoryProvider } from '@nestjs/common';

import type { AppConfig } from '../../../../../../config/app-config.js';
import { ApplyStorageEntitlement } from '../../../../application/use-cases/commands/attachment/apply-storage-entitlement/apply-storage-entitlement.use-case.js';
import { ReconcileStorageEntitlements } from '../../../../application/use-cases/commands/attachment/reconcile-storage-entitlements/reconcile-storage-entitlements.use-case.js';
import {
  BillingCalls,
  billingAnswersReadWithinTheCall,
  HttpBillingEntitlements,
} from '../../../../infrastructure/adapters/billing/http-billing-entitlements.adapter.js';
import { DrizzleEntitlementReconciliationCursor } from '../../../../infrastructure/persistence/drizzle/repositories/attachment/drizzle-entitlement-reconciliation-cursor.repository.js';
import { DrizzleStorageEntitlementDirectory } from '../../../../infrastructure/persistence/drizzle/repositories/attachment/drizzle-storage-entitlement-directory.repository.js';
import { ReconcileStorageEntitlementsHandler } from '../../../../presentation/jobs/handlers/attachment/reconcile-storage-entitlements.handler.js';

/**
 * Builds the reconciliation with the client of Billing signed as `storage-service` whenever
 * `BILLING_SERVICE_URL` and `STORAGE_SERVICE_INTERNAL_TOKEN_PRIVATE_JWK` are configured, or `null`
 * without them. `STORAGE_ENTITLEMENT_RECONCILIATION_ENABLED` only decides whether it is scheduled.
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
      if (baseUrl === undefined || privateJwk === undefined) return null;
      // The requests sent, shared by the wrapped fetch and the adapter, which tell a tripped call.
      const calls = new BillingCalls();
      const client = new InternalHttpClient({
        service: 'billing-service',
        baseUrl,
        signer: await InternalTokenSigner.create({ issuer: 'storage-service', privateJwk }),
        callTimeoutMs: 2_000,
        // Its own breaker, which Billing's answers about one organization never open, and which
        // counts a body that stalls.
        fetch: billingAnswersReadWithinTheCall(fetch, calls),
      });
      return new ReconcileStorageEntitlements(
        new DrizzleEntitlementReconciliationCursor(system),
        new DrizzleStorageEntitlementDirectory(system),
        new HttpBillingEntitlements(client, calls),
        apply,
      );
    },
  };

/**
 * Schedules the reconciliation on its system queue while the switch is on (the configuration then
 * requires the client), and removes the schedule while it is off.
 */
export function reconcileStorageEntitlementsHandlerProvider(
  queue: string,
): FactoryProvider<ReconcileStorageEntitlementsHandler> {
  return {
    provide: ReconcileStorageEntitlementsHandler,
    inject: [JobWorkerRegistry, JobScheduler, ReconcileStorageEntitlements, CONFIG],
    useFactory: (
      workers: JobWorkerRegistry,
      scheduler: JobScheduler,
      reconcile: ReconcileStorageEntitlements | null,
      { STORAGE_ENTITLEMENT_RECONCILIATION_ENABLED }: Readonly<AppConfig>,
    ): ReconcileStorageEntitlementsHandler =>
      new ReconcileStorageEntitlementsHandler(
        workers,
        scheduler,
        reconcile ?? {
          execute: () => Promise.reject(new Error('Storage entitlement reconciliation is off.')),
        },
        queue,
        STORAGE_ENTITLEMENT_RECONCILIATION_ENABLED && reconcile !== null,
      ),
  };
}
