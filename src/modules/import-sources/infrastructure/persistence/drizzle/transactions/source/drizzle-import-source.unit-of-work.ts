import type { TenantTransactionRunner } from '@cadenway/nest-common/database';

import type { ImportSourceTransaction } from '../../../../../application/models/source/import-source-transaction.model.js';
import {
  ImportSourceUnavailable,
  type ImportSourceUnitOfWork,
} from '../../../../../application/ports/outbound/transactions/source/import-source-unit-of-work.port.js';
import type { AesImportSourceReceiptCipher } from '../../../../adapters/crypto/aes-import-source-receipt-cipher.adapter.js';
import { DrizzleImportSourceTransaction } from '../../repositories/source/drizzle-import-source-transaction.repository.js';

/** Runs import-source work in the tenant transaction of the verified request organization. */
export class DrizzleImportSourceUnitOfWork implements ImportSourceUnitOfWork {
  // #region Constructor
  /** Binds the tenant runner and the receipt cipher, absent without object storage. */
  public constructor(
    private readonly tenant: TenantTransactionRunner,
    private readonly cipher: AesImportSourceReceiptCipher | null,
  ) {}
  // #endregion

  // #region Methods
  /** Refuses an organization other than the one of the request context. */
  public run<T>(
    organizationId: string,
    work: (store: ImportSourceTransaction) => Promise<T>,
  ): Promise<T> {
    return this.tenant.run((scope) => {
      if (scope.organizationId?.toLowerCase() !== organizationId.toLowerCase()) {
        throw new ImportSourceUnavailable();
      }
      return work(new DrizzleImportSourceTransaction(scope, this.cipher));
    });
  }
  // #endregion
}
