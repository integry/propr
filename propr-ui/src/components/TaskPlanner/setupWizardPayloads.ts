import type { PlannerConfig } from './setupWizardHooks';
import type { DraftSetupSnapshot } from './useAutoDraftCreation';

type DraftSetupConfig = Pick<
  PlannerConfig,
  | 'mode'
  | 'baseBranch'
  | 'granularity'
  | 'contextLevel'
  | 'compress'
  | 'contextRepositories'
  | 'generationModel'
  | 'manualFiles'
  | 'excludedFiles'
>;

export function buildGenerationPayload(config: PlannerConfig) {
  if (config.mode === 'import') return { baseBranch: config.baseBranch, generationModel: config.generationModel || undefined };
  return {
    baseBranch: config.baseBranch,
    granularity: config.granularity,
    contextLevel: config.contextLevel,
    compress: config.compress,
    contextRepositories: config.contextRepositories,
    generationModel: config.generationModel || undefined,
    excludedFiles: config.excludedFiles.length > 0 ? config.excludedFiles : undefined,
  };
}

export function getDraftSetupSnapshot(
  config: DraftSetupConfig
): DraftSetupSnapshot {
  if (config.mode === 'import') return { mode: 'import', baseBranch: config.baseBranch, generationModel: config.generationModel ?? undefined };
  return {
    baseBranch: config.baseBranch,
    granularity: config.granularity,
    contextLevel: config.contextLevel,
    compress: config.compress,
    contextRepositories: config.contextRepositories,
    generationModel: config.generationModel ?? undefined,
    manualFiles: config.manualFiles,
    excludedFiles: config.excludedFiles,
  };
}
