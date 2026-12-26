import {
  discoverProjectConfiguration,
  isPotentialLocalImport,
  resolveModuleImport,
  scanRepository
} from "@forgeiq/repository-intel";
import {
  createForgeIQRepositoryAnalysisAdapter,
  type ForgeIQRepositoryAnalysisAdapter
} from "@super/forgeiq-adapter";

/** Use ForgeIQ's existing scanner, parsers, resolver and AST cache. */
export function createHostRepositoryBrainAdapter(): ForgeIQRepositoryAnalysisAdapter<unknown> {
  return createForgeIQRepositoryAnalysisAdapter(
    {
      scanRepository,
      discoverProjectConfiguration,
      isPotentialLocalImport,
      resolveModuleImport
    },
    { version: "0.2.4" }
  );
}
