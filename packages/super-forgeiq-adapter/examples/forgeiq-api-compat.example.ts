/**
 * ForgeIQ-host-only wiring example.
 *
 * Copy this into the existing @forgeiq/cli package after adding
 * @super/forgeiq-adapter and @super/engine as workspace dependencies.
 * This file is intentionally outside src/ so the standalone Super build does
 * not resolve host-only packages.
 */
import {
  discoverProjectConfiguration,
  isPotentialLocalImport,
  resolveModuleImport,
  scanRepository
} from "@forgeiq/repository-intel";
import { createForgeIQRepositoryAnalysisAdapter } from "@super/forgeiq-adapter";

export function createForgeIQSuperAdapter() {
  return createForgeIQRepositoryAnalysisAdapter(
    {
      scanRepository,
      discoverProjectConfiguration,
      resolveModuleImport,
      isPotentialLocalImport
    },
    { version: "0.2.4" }
  );
}
