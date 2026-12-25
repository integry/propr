import { expect, test } from '@playwright/test';
import type { AgentConfig } from '../src/api/proprTypes';
import { AGENT_MODELS } from '@propr/shared';
import { mockConfiguration } from './coding-agents-configuration.fixtures';

const direct = (type: AgentConfig['type'], alias: string, enabled = true): AgentConfig => ({
  id: alias, alias, type, enabled, configPath: '~/fixture-' + alias, dockerImage: 'fixture',
  supportedModels: [AGENT_MODELS[type][0]?.id ?? 'fixture-model'],
});
const fixtures = [
  direct('vibe','vibe'), direct('codex','codex-tg'), direct('dot','dot'),
  direct('claude','claude-second',false), direct('grok','grok'), direct('antigravity','antigravity'),
  direct('codex','codex'), direct('claude','claude'), direct('opencode','opencode'),
];
for(const width of [1440,390]) test(`provider groups are sorted, collapsed and opt-in at ${width}px`,async({page},testInfo)=>{
  await page.setViewportSize({width,height:900});
  const writes:string[] = [];
  let settings = {providers:[] as string[],coverage:{}};
  await mockConfiguration(page,fixtures,(route,{pathname})=>{
    if(pathname==='/api/config/provider-account-groups') return route.fulfill({json:settings});
    if(pathname==='/api/config/agents/model-catalog') return route.fulfill({json:{check:'current', available:null, installed:{revision:'fixture',changedAt:null,source:'bundled',agents:{}}}});
    if(pathname==='/api/config/provider-account-groups/codex'){
      writes.push(pathname);
      settings={providers:route.request().postDataJSON().enabled?['codex']:[],coverage:{}};
      return route.fulfill({json:settings});
    }
    if(pathname.endsWith('/health')) return route.fulfill({json:{status:'ready'}});
  });
  await page.goto('/ai-agents');
  if(width<768) await page.getByRole('button',{name:'Configuration',exact:true}).click();
  const scope=page.getByTestId(width<768?'ai-agents-mobile-configuration-scroll':'ai-agents-configuration-pane');
  const cards=scope.locator('.coding-agent-name [title]');
  await expect(cards).toHaveCount(fixtures.length);
  expect(await cards.evaluateAll(els=>els.map(e=>e.getAttribute('title')))).toEqual([
    'antigravity','claude','claude-second','codex','codex-tg','dot','grok','opencode','vibe'
  ]);
  await expect(scope.getByRole('region',{name:'Account switching',exact:true})).toHaveCount(0);
  const codex=scope.getByRole('region',{name:'Codex account group'});
  const claude=scope.getByRole('region',{name:'Claude account group'});
  await expect(scope.getByRole('region',{name:'Grok account group'})).toHaveCount(0);
  await expect(scope.getByRole('checkbox',{name:/Grok account switching/})).toHaveCount(0);
  const switchbox=codex.getByRole('checkbox',{name:/Codex account switching/});
  await expect(switchbox).toBeEnabled(); await expect(switchbox).not.toBeChecked();
  await expect(claude.getByRole('checkbox',{name:/Claude account switching/})).toBeDisabled();
  const groupDisclosure=codex.getByRole('button',{name:/Codex accounts/});
  await expect(groupDisclosure).toHaveAttribute('aria-expanded','false');
  const controlBox = (await switchbox.locator('..').boundingBox())!;
  const disclosureBox = (await groupDisclosure.boundingBox())!;
  if (width === 1440) expect(controlBox.x).toBeGreaterThanOrEqual(disclosureBox.x + disclosureBox.width - 1);
  else expect(controlBox.y).toBeGreaterThanOrEqual(disclosureBox.y + disclosureBox.height - 1);
  await expect(codex.getByRole('button',{name:'More actions for codex-tg',includeHidden:true})).toBeHidden();
  await expect(scope.getByText('Dot worker setup',{exact:true})).toBeHidden();
  await scope.screenshot({path:testInfo.outputPath('providers-collapsed.png')});
  await switchbox.press('Space'); await expect(switchbox).toBeChecked();
  await expect(groupDisclosure).toHaveAttribute('aria-expanded','false');
  await groupDisclosure.press('Enter'); await expect(groupDisclosure).toHaveAttribute('aria-expanded','true');
  await expect(codex.getByRole('button',{name:'More actions for codex-tg'})).toBeVisible();
  await expect(codex.getByText('accounts-codex',{exact:true})).toBeVisible();
  expect(await codex.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  expect(await scope.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  await scope.screenshot({path:testInfo.outputPath('provider-expanded.png')});
  await switchbox.press('Space'); await expect(switchbox).not.toBeChecked();
  await expect(groupDisclosure).toHaveAttribute('aria-expanded','true');
  await expect(codex.getByRole('button',{name:'More actions for codex-tg'})).toBeVisible();
  expect(writes).toEqual(['/api/config/provider-account-groups/codex','/api/config/provider-account-groups/codex']);
});

test('a remaining single account has no group checkbox but the previously enabled automatic route can be disabled',async({page})=>{
  await page.setViewportSize({width:1280,height:900});
  let providers=['codex','grok'];
  await mockConfiguration(page,[direct('codex','codex')],(route,{pathname})=>{
    if(pathname==='/api/config/provider-account-groups') return route.fulfill({json:{providers}});
    if(pathname==='/api/config/provider-account-groups/grok'){
      expect(route.request().postDataJSON()).toEqual({enabled:false});
      providers=['codex']; return route.fulfill({json:{providers}});
    }
  });
  await page.goto('/ai-agents');
  const scope=page.getByTestId('ai-agents-configuration-pane');
  await expect(scope.getByRole('checkbox',{name:/account switching/})).toHaveCount(0);
  await expect(scope.getByRole('region',{name:/account group/})).toHaveCount(0);
  await expect(scope.getByText(/Automatic routing for Codex is still enabled/)).toBeVisible();
  const orphan=scope.getByText(/Automatic routing for Grok is still enabled/);
  await expect(orphan).toBeVisible();
  await orphan.getByRole('button',{name:'Disable automatic routing'}).click();
  await expect(orphan).toHaveCount(0);
  await expect(scope.getByText(/Automatic routing for Codex is still enabled/)).toBeVisible();
});

for(const width of [320,390]) test(`collapsed group capacity and Dot setup status stay truthful at ${width}px`,async({page},testInfo)=>{
  await page.setViewportSize({width,height:900});
  const codex=direct('codex','codex');
  const sameHome={...direct('codex','codex-duplicate'),configPath:codex.configPath};
  const items=[sameHome,direct('pi','pi-two'),direct('dot','dot'),codex,direct('pi','pi-one')];
  await mockConfiguration(page,items,(route,{pathname})=>{
    if(pathname==='/api/config/provider-account-groups') return route.fulfill({json:{providers:['codex'],coverage:{codex:{accountIds:[codex.id],models:{[codex.supportedModels[0]]:1}}}}});
    if(pathname==='/api/config/agents/model-catalog') return route.fulfill({json:{check:'current', available:null, installed:{revision:'fixture',changedAt:null,source:'bundled',agents:{}}}});
    if(pathname.endsWith('/health')){
      const agentId=pathname.split('/')[3];
      return route.fulfill({json:agentId==='dot'
        ?{agentId,status:'error',errorCode:'runtime_unavailable',dotSetupStatus:'worker_not_configured',error:'private fixture runtime error'}
        :{agentId,status:'ready'}});
    }
  });
  await page.goto('/ai-agents');
  await page.getByRole('button',{name:'Configuration',exact:true}).click();
  const scope=page.getByTestId('ai-agents-mobile-configuration-scroll');
  const codexGroup=scope.getByRole('region',{name:'Codex account group'});
  const header=codexGroup.getByRole('button',{name:/Codex accounts/});
  await expect(header).toContainText("2 accounts · 2 health-ready");
  await expect(header.getByText('1 configured candidate',{exact:true})).toBeVisible();
  await expect(header).not.toContainText('2 configured candidates');
  await expect(header).toHaveAttribute('aria-expanded','false');
  const dot=scope.locator('.coding-agent-card').filter({has:page.getByRole('button',{name:'More actions for dot'})});
  const badge=dot.locator('.coding-agent-status').getByRole('status');
  await expect(badge).toHaveText('Needs setup');
  await expect(badge).not.toHaveAttribute('title',/private fixture runtime error/);
  await expect(dot.getByText('Dot worker setup',{exact:true})).toBeHidden();
  await expect(dot.getByText('Pending work',{exact:true})).toBeHidden();
  await expect(dot.getByText('Connected Dots',{exact:true})).toBeHidden();
  const pi=scope.getByRole('region',{name:'Pi account group'});
  await expect(pi.getByRole('button',{name:/Pi accounts/})).toBeVisible();
  for(const provider of [codexGroup,pi]){
    const summary=provider.getByRole('button',{name:/accounts/});
    const label=provider.getByTestId('provider-group-name');
    expect(await label.evaluate(el=>el.clientHeight<=parseFloat(getComputedStyle(el).lineHeight)+1 && el.scrollWidth<=el.clientWidth+1)).toBe(true);
    const checkbox=provider.getByRole('checkbox',{name:/account switching/});
    const switchBox=await checkbox.locator('..').boundingBox();
    const groupBox=await summary.boundingBox();
    expect(switchBox!.height).toBeGreaterThanOrEqual(35);
    expect(switchBox!.y).toBeGreaterThanOrEqual(groupBox!.y+groupBox!.height-1);
    expect(await provider.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  }
  expect(await scope.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  await scope.screenshot({path:testInfo.outputPath('truthful-compact-status.png')});
});
