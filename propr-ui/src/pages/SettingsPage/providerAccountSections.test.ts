import { expect, it } from 'vitest';
import type { AgentConfig } from '../../api/proprApi';
import { providerAccountSections } from './providerAccountSections';

const agent = (type: AgentConfig['type'], alias: string, enabled = true): AgentConfig =>
  ({id:alias,type,alias,enabled,configPath:'',dockerImage:'',supportedModels:[]});
it('sorts provider groups and aliases, retaining disabled accounts and never rewriting the supplied order', () => {
  const fixtures = [agent('codex','zebra'),agent('dot','worker'),agent('claude','codex-lookalike'),agent('codex','alpha',false),
    agent('antigravity','z-first'),agent('grok','a-last'),agent('codex','Beta')];
  expect(providerAccountSections(fixtures).map(s => [s.provider,s.agents.map(a=>a.alias)])).toEqual([
    ['antigravity',['z-first']],['claude',['codex-lookalike']],['codex',['alpha','Beta','zebra']],['dot',['worker']],['grok',['a-last']]
  ]);
  expect(fixtures.map(a=>a.alias)).toEqual(['zebra','worker','codex-lookalike','alpha','z-first','a-last','Beta']);
});
it('preserves a saved automatic route after all accounts were removed, without accepting unsupported aliases', () => {
  expect(providerAccountSections([],['claude','dot','not-a-provider','codex']).map(s=>[s.provider,s.agents])).toEqual([['claude',[]],['codex',[]]]);
});
