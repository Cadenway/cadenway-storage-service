import { Module, type MiddlewareConsumer, type NestModule } from '@nestjs/common';

import { noStoreImportSources } from '../../infrastructure/http/no-store-import-sources.middleware.js';
import { importSourceObjectsProvider } from './composition/providers/adapters/source/import-source-objects.provider.js';
import {
  cleanImportSourcesHandlerProvider,
  importSourceProviders,
} from './composition/providers/use-cases/source/import-sources.use-cases.provider.js';
import { EraseOrganizationImportSources } from './public/source/erase-organization-import-sources.js';
import { FenceOrganizationImportSources } from './public/source/fence-organization-import-sources.js';
import { ImportSourcesController } from './presentation/http/controllers/source/import-sources.controller.js';

/** Composition boundary of the temporary files of the imports. */
@Module({
  controllers: [ImportSourcesController],
  providers: [
    importSourceObjectsProvider,
    ...importSourceProviders,
    cleanImportSourcesHandlerProvider,
  ],
  exports: [FenceOrganizationImportSources, EraseOrganizationImportSources],
})
export class ImportSourcesModule implements NestModule {
  // #region Methods
  /** Keeps signed transfers, file bytes and refusals out of caches. */
  public configure(consumer: MiddlewareConsumer): void {
    consumer.apply(noStoreImportSources).forRoutes(ImportSourcesController);
  }
  // #endregion
}
