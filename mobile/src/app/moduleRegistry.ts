import { EvaluatorModuleContract, fixtureEvaluatorStub } from '../domain';
import { defaultOcrModule, OcrModuleContract } from '../features/ocr';
import { CachedCatalogService } from '../features/scan/cachedCatalogService';
import { CatalogAdapter } from '../features/scan/catalogTypes';
import { FixtureCatalogAdapter } from '../features/scan/fixtureCatalog';
import { HttpCatalogAdapter } from '../features/scan/httpCatalogAdapter';
import { KnowledgeModuleContract, liveKnowledgeModule } from '../knowledge';
import { ProfileModuleContract } from '../profile';
import { SqliteLookupCacheStore } from '../storage/sqliteLookupCache';
import { sqliteProfileModule } from '../storage/sqliteProfiles';
import { liveSyncModule, SyncModuleContract } from '../sync';
import { APP_CONFIG } from './config';

export const defaultLookupCacheStore = new SqliteLookupCacheStore();

export const defaultUpstreamCatalogAdapter: CatalogAdapter =
  APP_CONFIG.catalogMode === 'api'
    ? new HttpCatalogAdapter({ baseUrl: APP_CONFIG.apiBaseUrl })
    : new FixtureCatalogAdapter({
        includeVerifiedVn: true,
        includeLocalTestProducts: true,
      });

export const defaultCatalogService = new CachedCatalogService({
  upstream: defaultUpstreamCatalogAdapter,
  cacheStore: defaultLookupCacheStore,
});

export interface AppModuleRegistry {
  catalog: CatalogAdapter;
  profiles: ProfileModuleContract;
  evaluator: EvaluatorModuleContract;
  knowledge: KnowledgeModuleContract;
  ocr: OcrModuleContract;
  sync: SyncModuleContract;
}

export const ModuleRegistry: AppModuleRegistry = {
  catalog: defaultCatalogService,
  profiles: sqliteProfileModule,
  evaluator: fixtureEvaluatorStub,
  knowledge: liveKnowledgeModule,
  ocr: defaultOcrModule,
  sync: liveSyncModule,
};

export function registerCatalogAdapter(adapter: CatalogAdapter): void {
  ModuleRegistry.catalog = adapter;
}

export function registerProfileModule(mod: ProfileModuleContract): void {
  ModuleRegistry.profiles = mod;
}

export function registerEvaluatorModule(mod: EvaluatorModuleContract): void {
  ModuleRegistry.evaluator = mod;
}

export function registerKnowledgeModule(mod: KnowledgeModuleContract): void {
  ModuleRegistry.knowledge = mod;
}

export function registerOcrModule(mod: OcrModuleContract): void {
  ModuleRegistry.ocr = mod;
}

export function registerSyncModule(mod: SyncModuleContract): void {
  ModuleRegistry.sync = mod;
}
