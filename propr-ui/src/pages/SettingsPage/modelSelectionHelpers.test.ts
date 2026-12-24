import { describe, expect, it } from 'vitest';
import { buildImplementationAgentOptions, buildAllModelOptions, buildContextAnalysisOptions, buildSelectableModels, buildPlanGenerationOptions, buildPrReviewOptions, buildSummarizationOptions } from './modelSelectionHelpers';

describe('Claude model recommendations', () => {
  it('recommends Sonnet 5.6 instead of legacy Sonnet releases', () => {
    const agents = [{
      alias: 'claude',
      enabled: true,
      supportedModels: ['claude-sonnet-5', 'claude-sonnet-5-5', 'claude-sonnet-5-6', 'claude-sonnet-4-6'],
    }];

    for (const options of [buildPlanGenerationOptions(agents), buildPrReviewOptions(agents)]) {
      expect(options.find(option => option.value === 'claude:claude-sonnet-5-6')?.isRecommended).toBe(true);
      expect(options.find(option => option.value === 'claude:claude-sonnet-5-5')?.isRecommended).toBe(false);
      expect(options.find(option => option.value === 'claude:claude-sonnet-5')?.isRecommended).toBe(false);
      expect(options.find(option => option.value === 'claude:claude-sonnet-4-6')?.isRecommended).toBe(false);
      expect(options[0]?.value).toBe('claude:claude-sonnet-5-6');
    }
  });

  it('recommends Opus 5.6 instead of the legacy Opus 5.5 for planning and review', () => {
    const agents = [{
      alias: 'claude',
      enabled: true,
      supportedModels: ['claude-opus-5-5', 'claude-opus-5-6'],
    }];

    for (const options of [buildPlanGenerationOptions(agents), buildPrReviewOptions(agents)]) {
      expect(options.find(option => option.value === 'claude:claude-opus-5-6')?.isRecommended).toBe(true);
      expect(options.find(option => option.value === 'claude:claude-opus-5-5')?.isRecommended).toBe(false);
      expect(options[0]?.value).toBe('claude:claude-opus-5-6');
    }
  });

  it('recommends Fable 5.2 instead of the legacy Fable 5.1 for planning and review', () => {
    const agents = [{
      alias: 'claude',
      enabled: true,
      supportedModels: ['claude-fable-5-1', 'claude-fable-5-2'],
    }];

    for (const options of [buildPlanGenerationOptions(agents), buildPrReviewOptions(agents)]) {
      expect(options.find(option => option.value === 'claude:claude-fable-5-2')?.isRecommended).toBe(true);
      expect(options.find(option => option.value === 'claude:claude-fable-5-1')?.isRecommended).toBe(false);
      expect(options[0]?.value).toBe('claude:claude-fable-5-2');
    }
  });

  it('recommends GPT-6.3 Astra instead of the legacy GPT-6.2 and GPT-6 Astra for planning and review', () => {
    const agents = [{
      alias: 'codex',
      enabled: true,
      supportedModels: ['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.3-astra'],
    }];

    for (const options of [buildPlanGenerationOptions(agents), buildPrReviewOptions(agents)]) {
      expect(options.find(option => option.value === 'codex:gpt-6.3-astra')?.isRecommended).toBe(true);
      expect(options.find(option => option.value === 'codex:gpt-6.2-astra')?.isRecommended).toBe(false);
      expect(options.find(option => option.value === 'codex:gpt-6-astra')?.isRecommended).toBe(false);
      expect(options.find(option => option.value === 'codex:gpt-6.2-sol')?.isRecommended).toBe(false);
      expect(options.find(option => option.value === 'codex:gpt-6.1-sol')?.isRecommended).toBe(false);
      expect(options[0]?.value).toBe('codex:gpt-6.3-astra');
    }
  });

  it('recommends Haiku 5.5 instead of Haiku 4.5 for lightweight work', () => {
    const agents = [{
      alias: 'claude',
      enabled: true,
      supportedModels: ['claude-haiku-4-5-20251001', 'claude-haiku-5-5'],
    }];

    for (const options of [buildSummarizationOptions(agents), buildContextAnalysisOptions(agents)]) {
      expect(options.find(option => option.value === 'claude:claude-haiku-5-5')?.isRecommended).toBe(true);
      expect(options.find(option => option.value === 'claude:claude-haiku-4-5-20251001')?.isRecommended).toBe(false);
      expect(options[0]?.value).toBe('claude:claude-haiku-5-5');
    }
  });
});

describe('Antigravity model recommendations', () => {
  it('recommends Gemini 4 Hydrogen for planning, review and lightweight work', () => {
    const agents = [{
      alias: 'antigravity',
      enabled: true,
      supportedModels: ['antigravity-gemini-4-carbon', 'antigravity-gemini-4-hydrogen', 'antigravity-gpt-oss-120b'],
    }];

    for (const options of [buildPlanGenerationOptions(agents), buildPrReviewOptions(agents)]) {
      expect(options[0]).toMatchObject({ value: 'antigravity:antigravity-gemini-4-hydrogen', label: 'antigravity - Antigravity Gemini 4 Hydrogen', isRecommended: true });
      expect(options.find(option => option.value === 'antigravity:antigravity-gemini-4-carbon')?.isRecommended).toBe(false);
    }
    // Gemini 3.8 Flash is discontinued; Hydrogen is the fast Gemini for summaries.
    expect(buildSummarizationOptions(agents)[0]).toMatchObject({ value: 'antigravity:antigravity-gemini-4-hydrogen', isRecommended: true });
  });
});


describe('Vibe GLM selection', () => {
  it('offers GLM 5.4 and 5.3 and excludes retired GLM 5.2 in agent configuration, task, planning and review options', () => {
    const models = buildSelectableModels('vibe', []);
    const agents = [{ alias: 'mistral-work', enabled: true, supportedModels: models.map(model => model.id) }];
    expect(agents[0].supportedModels).not.toContain('zai-glm-5-2');
    for (const build of [buildAllModelOptions, buildPlanGenerationOptions, buildPrReviewOptions]) {
      const options = build(agents);
      expect(options.some(option => option.value === 'mistral-work:zai-glm-5-2')).toBe(false);
      for (const minor of ['4', '3']) {
        expect(options.find(option => option.value === `mistral-work:zai-glm-5-${minor}`)).toMatchObject({
          label: `mistral-work - GLM 5.${minor}`, enabled: true,
        });
      }
    }
    expect(models.some(model => model.id.startsWith('devstral'))).toBe(false);
  });
});

it('lists a stable group target beside direct pins, without guessing from a physical alias', () => {
  const agents = [
    { type: 'codex', kind: 'direct', alias: 'weekend', enabled: true, supportedModels: ['gpt-6.3-astra'] },
    { type: 'codex', kind: 'provider_group', alias: 'accounts-codex', enabled: true, supportedModels: ['gpt-6.3-astra', 'gpt-6-luna'] },
    { type: 'claude', kind: 'direct', alias: 'accounts-claude', enabled: true, supportedModels: [] },
  ];
  expect(buildImplementationAgentOptions(agents)).toEqual(expect.arrayContaining([
    { value: 'accounts-codex', label: 'Codex accounts (automatic)', isRecommended: false },
    { value: 'accounts-claude', label: 'accounts-claude', isRecommended: true },
  ]));
  const options = buildAllModelOptions(agents);
  expect(options).toHaveLength(3);
  expect(options.map(o => o.value)).toEqual(['weekend:gpt-6.3-astra', 'accounts-codex:gpt-6.3-astra', 'accounts-codex:gpt-6-luna']);
  expect(options[2].label).toMatch(/^Codex accounts \(automatic\) - GPT-6 Luna$/);
});
