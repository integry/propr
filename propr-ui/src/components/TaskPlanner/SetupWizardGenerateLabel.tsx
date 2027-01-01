import { GenerateButtonContent } from './SetupWizardComponents';
import type { PlannerConfig } from './setupWizardHooks';
import { getEstimatedIssueText } from './setupWizardUtils';

export function SetupGenerateLabel({ isDemoMode, importing, isCreating, isGenerating, isNewMode, granularity }: {
  isDemoMode: boolean; importing: boolean; isCreating: boolean; isGenerating: boolean; isNewMode: boolean; granularity: PlannerConfig['granularity'];
}) {
  if (isDemoMode) return 'Read-only demo';
  if (importing) return isCreating || isGenerating ? 'Importing plan…' : 'Import plan';
  return <GenerateButtonContent isNewMode={isNewMode} isCreating={isCreating} isGenerating={isGenerating} issueCountText={getEstimatedIssueText(granularity)} />;
}
