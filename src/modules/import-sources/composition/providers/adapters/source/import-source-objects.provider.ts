import { CONFIG } from '@cadenway/nest-common';
import type { FactoryProvider } from '@nestjs/common';

import type { AppConfig } from '../../../../../../config/app-config.js';
import { UploadTransferTicket } from '../../../../../../infrastructure/object-storage/upload-transfer-ticket.js';
import { ImportSourceUnavailable } from '../../../../application/models/source/import-source-unavailable.model.js';
import type { ImportSourceObjects } from '../../../../application/ports/outbound/object-storage/source/import-source-objects.port.js';
import { S3ImportSourceObjects } from '../../../../infrastructure/adapters/object-storage/s3-import-source-objects.adapter.js';
import { IMPORT_SOURCE_OBJECTS } from '../../../tokens/source/import-sources.token.js';

function objectStoreUnavailable(): Promise<never> {
  return Promise.reject(new ImportSourceUnavailable());
}

/** Uses the service's bucket and transfer mode, or refuses every operation without storage. */
export const importSourceObjectsProvider: FactoryProvider<ImportSourceObjects> = {
  provide: IMPORT_SOURCE_OBJECTS,
  inject: [CONFIG],
  useFactory: ({ objectStorage }: Readonly<AppConfig>): ImportSourceObjects => {
    if (objectStorage === undefined) {
      return {
        verifyErasureAccess: objectStoreUnavailable,
        sign: objectStoreUnavailable,
        promote: objectStoreUnavailable,
        open: objectStoreUnavailable,
        erase: objectStoreUnavailable,
        // Storage may only be unavailable to this deployment: an erasure fails and retries.
        eraseOrganization: objectStoreUnavailable,
      };
    }
    return new S3ImportSourceObjects(
      objectStorage.bucket,
      {
        endpoint: objectStorage.endpoint,
        region: objectStorage.region,
        forcePathStyle: objectStorage.forcePathStyle,
        credentials: {
          accessKeyId: objectStorage.accessKeyId,
          secretAccessKey: objectStorage.secretAccessKey,
        },
      },
      objectStorage.publicEndpoint,
      objectStorage.eraseTransientVersions,
      objectStorage.uploadTransfer.mode === 'local-one-shot'
        ? new UploadTransferTicket(objectStorage.uploadTransfer.url, objectStorage.receiptKeys)
        : undefined,
    );
  },
};
