import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, appendFileSync, chmodSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';
import { buildRequired, firstParentCommits, manifestByteLimit, historyLimit, sources, validationSources } from '../scripts/model-catalog/paths.mjs';
import { generateCatalog } from '../scripts/model-catalog/generate.mjs';
import { publishCatalog, r2Store } from '../scripts/model-catalog/publish.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const sha = body => createHash('sha256').update(body).digest('hex');
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const when = day => `2026-12-${String(day).padStart(2, '0')}T12:00:00.000Z`;
const ptr = 'models/v1/manifest.json';
const temp = t => { const dir = mkdtempSync(join(tmpdir(), 'propr-model-feed-test-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };

test('end-to-end generation from committed models; deterministic bytes, minimums, legacy and real last change', t => {
  const repo = temp(t), output = temp(t);
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  git('init', '-b', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
  function commit(day, msg) {
    git('add', '.');
    execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', msg], { cwd: repo, stdio: 'pipe',
      env: { ...process.env, GIT_AUTHOR_DATE: when(day), GIT_COMMITTER_DATE: when(day) } });
  }
  writeFileSync(join(repo,'README.md'),'seed'); commit(1, 'pre-feed');
  for (const file of [...sources,...validationSources]) { mkdirSync(dirname(join(repo,file)),{ recursive: true }); cpSync(join(root,file),join(repo,file)); }
  commit(2, 'introduce v1');
  const generate = () => generateCatalog(repo, output);
  const initial = generate(); assert.equal(initial.changedAt, when(2));
  assert.deepEqual(initial.previousRevisions, []);
  const read = ({revision}) => readFileSync(join(output,'models','v1',`catalog-${revision}.json`));
  const raw = read(initial);
  assert.equal(sha(raw), initial.revision);
  assert.equal(raw.at(-1), 10);
  const payload = JSON.parse(raw);
  assert.equal(payload.schemaVersion, 1);
  assert.deepEqual(Object.keys(payload.agents), ['antigravity','claude','codex','dot','grok','opencode','pi','vibe']);
  assert.ok(payload.agents.codex.some(m => m.id === 'gpt-6.2-sol' && m.minAgentVersion === '0.169.0'));
  assert.ok(payload.agents.vibe.some(m => m.id === 'zai-glm-5-3' && m.lifecycle === 'legacy'));
  assert.ok(!payload.agents.antigravity.some(m => m.id === 'antigravity-gemini-3.8-flash'));
  assert.ok(!raw.includes('configPath') && !raw.includes('dockerImage') && !raw.includes('npmPackage'));
  appendFileSync(join(repo,sources[2]), '\n// Cosmetic catalog source edit\n'); commit(3, 'comment only');
  writeFileSync(join(repo,'README.md'),'elsewhere'); commit(4,'unrelated');
  assert.deepEqual(generate(), initial);
  const file = join(repo,sources[2]), src = readFileSync(file,'utf8');
  // Inject a realistic future version into the base catalog. No generator edit needed.
  writeFileSync(file, src.replace('export const CLAUDE_MODELS: ModelInfo[] = [',
    `export const CLAUDE_MODELS: ModelInfo[] = [
  { id: 'claude-test-next', name:'Claude Test Next', shortName:'Test Next', shortAlias:'testnext', githubLabel:'llm-claude-testnext', contextWindow:'1M', maxTokens:1000000, openRouterId:'anthropic/claude-test-next', minAgentVersion:'1.2.3' },`));
  commit(5, 'add model');
  const next = generate(); assert.notEqual(next.revision, initial.revision); assert.equal(next.changedAt, when(5));
  assert.deepEqual(next.previousRevisions, [initial.revision]);
  assert.equal(JSON.parse(read(next)).agents.claude[0].minAgentVersion, '1.2.3');
  assert.deepEqual(generate(), next);
  writeFileSync(file, src); commit(6, 'revert catalog');
  assert.deepEqual(generate(), { ...initial, changedAt: when(6), previousRevisions: [next.revision] });
  const pointer = readFileSync(join(output,'models','v1','manifest.json'),'utf8');
  writeFileSync(file, src.replace("minAgentVersion: '0.169.0'", "minAgentVersion: 'not-semver'"));
  commit(7, 'invalid model metadata');
  assert.throws(generate, /invalid model catalog/);
  assert.equal(readFileSync(join(output,'models','v1','manifest.json'),'utf8'), pointer);
  // Freeze the installed consumer's code and original registry, then build
  // a successor's real artifact from its updated, committed registry.
  const consumer = temp(t);
  writeFileSync(join(consumer,'package.json'),'{"type":"module"}');
  for (const [name,text] of [['modelDefinitions',src],
    ['modelCatalogValidation',readFileSync(join(root,validationSources[0]),'utf8')]]) {
    writeFileSync(join(consumer,name+'.js'),stripTypeScriptTypes(text));
  }
  // Keep the invalid negative-control revision out of the committed release
  // lineage, and publish this successor in the *same second* as its parent.
  git('reset','--hard','HEAD^');
  const oldAstra = src.split('\n').find(line => line.includes("id: 'gpt-6.3-astra'"));
  assert.ok(oldAstra);
  const successor = oldAstra.replaceAll('6.3','6.4').replace('0.177.0','0.201.0');
  const historic = oldAstra.replace("shortAlias: 'astra'", "shortAlias: 'gpt63-astra'").replace('llm-codex-astra','llm-codex-gpt63-astra');
  writeFileSync(file, src.replace(oldAstra, successor+'\n'+historic)
    .replace("export const DOT_MODEL_ID = 'dot-gpt-6.3-astra'","export const DOT_MODEL_ID = 'dot-gpt-6.4-astra'"));
  commit(6, 'same-second release moves the canonical alias and changes worker metadata');
  const upgraded = generate();
  assert.equal(upgraded.changedAt,when(6));
  assert.deepEqual(upgraded.previousRevisions, [initial.revision, next.revision]);
  assert.notEqual(upgraded.revision,initial.revision);
  const actual = read(upgraded);
  const parser = pathToFileURL(join(consumer,'modelCatalogValidation.js')).href;
  const accepted = JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',`
    import { readFileSync } from 'node:fs';
    import { parseModelCatalog } from ${JSON.stringify(parser)};
    process.stdout.write(JSON.stringify(parseModelCatalog(JSON.parse(readFileSync(0,'utf8')))));
  `],{input:actual, encoding:'utf8'}));
  assert.equal(accepted.agents.codex.find(row=>row.shortAlias==='astra').id,'gpt-6.4-astra');
  assert.equal(accepted.agents.codex.find(row=>row.id==='gpt-6.3-astra').shortAlias,'gpt63-astra');
  assert.equal(accepted.agents.dot[0].id,'dot-gpt-6.4-astra');
});

test('real PR merge history yields only object IDs and records the main-side catalog change', t => {
  const repo = temp(t), output = temp(t);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding:'utf8', stdio:'pipe' }).trim();
  const staged = (day, ...args) => execFileSync('git', args, { cwd: repo, stdio:'pipe',
    env: { ...process.env,GIT_AUTHOR_DATE:when(day),GIT_COMMITTER_DATE:when(day) } });
  const merge = (day, branch) => staged(day, 'merge','--no-ff','-m','synthetic PR merge',branch);
  const commit = day => { git('add','.'); staged(day,'commit','-m',`fixture ${day}`); return git('rev-parse','HEAD'); };
  git('init','-b','main');
  git('config','user.name','Fixture'); git('config','user.email','fixture@example.invalid');
  git('config','commit.gpgsign','false');
  git('config','log.decorate','full');
  git('config','format.pretty','fuller');
  writeFileSync(join(repo,'README.md'),'seed'); commit(1);
  git('checkout','-b','introduce-catalog');
  for(const file of [...sources,...validationSources]) { mkdirSync(dirname(join(repo,file)),{ recursive: true }); cpSync(join(root,file),join(repo,file)); }
  const topic = commit(2); git('checkout','main'); merge(3,'introduce-catalog');
  const introduced = git('rev-parse','HEAD');
  const installed = generateCatalog(repo,output);
  assert.equal(installed.changedAt,when(3));
  assert.deepEqual(installed.previousRevisions,[]);
  assert.deepEqual(firstParentCommits(git,'HEAD',sources),[introduced]);
  assert.notEqual(introduced,topic);

  git('checkout','-b','catalog-update');
  const f = join(repo,sources[2]);
  writeFileSync(f,readFileSync(f,'utf8').replace("name: 'GPT-6.3 Astra'","name: 'GPT-6.3 Astra New'"));
  commit(4); git('checkout','main'); merge(5,'catalog-update');
  const changed = git('rev-parse','HEAD');
  const update = generateCatalog(repo,output);
  assert.notEqual(update.revision,installed.revision);
  assert.equal(update.changedAt,when(5));
  assert.deepEqual(update.previousRevisions,[installed.revision]);

  git('checkout','-b','unrelated-update');
  writeFileSync(join(repo,'README.md'),'different'); commit(6);
  git('checkout','main'); merge(7,'unrelated-update');
  assert.deepEqual(generateCatalog(repo,output),update);
  assert.deepEqual(firstParentCommits(git,'HEAD',sources),[changed,introduced]);
  assert.deepEqual(firstParentCommits(git,'HEAD',sources,1),[changed]);
});

test('first-parent revision proof is bounded and retains newest unique digests', t => {
  const repo = temp(t), output = temp(t);
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  git('init','-b','main');
  for (const file of [...sources,...validationSources]) { mkdirSync(dirname(join(repo,file)),{ recursive: true }); cpSync(join(root,file),join(repo,file)); }
  const def = join(repo,sources[2]);
  const original = readFileSync(def,'utf8');
  const commit = i => {
    writeFileSync(def, original.replace("name: 'GPT-6.3 Astra'", `name: 'GPT-6.3 Astra ${i}'`));
    git('add','.');
    git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','commit','-m',`revision ${i}`);
  };
  const manifest = () => generateCatalog(repo,output);
  commit(0); const oldest = manifest().revision;
  commit(1); const cutoff = manifest().revision;
  commit(2); const boundary = manifest().revision;
  for(let i=3;i<=historyLimit+1;i++) commit(i);
  commit(historyLimit+2); const end = manifest();
  assert.equal(end.previousRevisions.length, historyLimit);
  assert.equal(new Set(end.previousRevisions).size, historyLimit);
  assert.equal(end.previousRevisions.at(-1), boundary);
  for(const disallowed of [oldest,cutoff,end.revision]) assert.ok(!end.previousRevisions.includes(disallowed));
  assert.ok(readFileSync(join(output,ptr)).length < manifestByteLimit);
});

test('full main diff catches relevant files after 300 sorted entries; unrelated, bootstrap and force handling', t => {
  const cwd = temp(t);
  const git = (...args) => execFileSync('git', args, { cwd, encoding:'utf8', stdio:'pipe' }).trim();
  git('init','-b','main');
  const commit = () => {
    git('add','.');
    git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','commit','-m','batch');
    return git('rev-parse','HEAD');
  };
  writeFileSync(join(cwd,'seed'),'A'); const first=commit();
  writeFileSync(join(cwd,'elsewhere'),'B'); const second=commit();
  const required=(before,head,event='push')=>buildRequired({cwd,before,head,event});
  assert.equal(required(first,second),false);
  for(let i=0;i<350;i++) writeFileSync(join(cwd,'aaa-'+i),'x');
  const def=join(cwd,sources[2]); mkdirSync(dirname(def),{recursive:true}); writeFileSync(def,'v1');
  const third=commit(); assert.equal(required(second,third),true);
  assert.equal(required('0'.repeat(40),third),true); assert.equal(required(A,third),true);
  assert.equal(required(undefined,third,'workflow_dispatch'),true);
});

function fixture(t) {
  const dir = temp(t), objects = new Map(), writes = [];
  mkdirSync(join(dir,'models','v1'), { recursive: true });
  const artifact = (body, day, previousRevisions) => {
    const revision = sha(body);
    const m = { schemaVersion: 1, revision, changedAt: when(day), previousRevisions };
    writeFileSync(join(dir,ptr), JSON.stringify(m)+'\n');
    writeFileSync(join(dir,'models','v1',`catalog-${revision}.json`),body);
    return { key:`models/v1/catalog-${revision}.json`, ...m };
  };
  const store = {
    get(k) { return objects.get(k) ?? null; },
    put(k,b,opts) {
      const current = objects.get(k);
      if (opts.create ? current : !current || opts.etag !== current.etag) throw Error('Precondition failed');
      writes.push(k); objects.set(k, { bytes: b, source:opts.source, etag:'"'+sha(b)+'"', cache:opts.cache });
    },
  };
  const publish = (overrides = {}) => publishCatalog({ dir,store,isCurrent:() => true,source:A,
    isAncestor:(old,now) => old === now || old === A && now === B, ...overrides });
  return { dir, objects, writes, artifact, publish, store };
}

test('blob before pointer, correct cache policies, immutable history, no-op repeated publications', async t => {
  const f = fixture(t), a = f.artifact('catalog A',1);
  await f.publish(); assert.deepEqual(f.writes,[a.key,ptr]);
  assert.match(f.objects.get(a.key).cache,/immutable/); assert.equal(f.objects.get(ptr).cache,'no-store');
  assert.equal(await f.publish(),'Catalog already current'); assert.equal(f.writes.length,2);
  f.objects.get(a.key).bytes = Buffer.from('damaged');
  await assert.rejects(f.publish(),/Invalid existing catalog blob/);
  f.objects.get(a.key).bytes = Buffer.from('catalog A');
  const b = f.artifact('catalog B',2); await f.publish({source:B});
  assert.deepEqual(f.writes,[a.key,ptr,b.key,ptr]); assert.equal(f.objects.get(a.key).bytes.toString(),'catalog A');
  f.artifact('catalog A',1);
  await assert.rejects(f.publish(),/not an ancestor/); assert.equal(JSON.parse(f.objects.get(ptr).bytes).revision,b.revision);
});

test('old manifest can be upgraded with bounded ancestry without rewriting its immutable blob', async t => {
  const f = fixture(t), a = f.artifact('catalog A',1);
  await f.publish(); assert.deepEqual(f.writes,[a.key,ptr]);
  f.artifact('catalog A',1,[sha('earlier')]);
  await f.publish({source:B}); assert.deepEqual(f.writes,[a.key,ptr,ptr]);
  assert.equal(await f.publish({source:B}),'Catalog already current');
  assert.deepEqual(JSON.parse(f.objects.get(ptr).bytes).previousRevisions,[sha('earlier')]);
  for(const invalid of [[a.revision], [sha('dupe'),sha('dupe')], ['not-a-sha'], Array.from({length:historyLimit+1},(_,i)=>sha(String(i)))]) {
    f.artifact('catalog A',1,invalid);
    await assert.rejects(f.publish({source:B}),/Invalid v1 manifest history/);
  }
  assert.deepEqual(f.writes,[a.key,ptr,ptr]);
});

test('tampering, supersession, damaged blobs and racing manifest writes never promote an older candidate', async t => {
  const f = fixture(t), a = f.artifact('a',1);
  writeFileSync(join(f.dir,a.key),'unexpected');
  await assert.rejects(f.publish(),/digest mismatch/); assert.equal(f.writes.length,0);
  f.artifact('a',1);
  assert.equal(await f.publish({isCurrent:() => false}),'Superseded by main'); assert.equal(f.writes.length,0);
  let reads = 0;
  assert.equal(await f.publish({isCurrent:() => ++reads === 1}),'Superseded by main');
  assert.deepEqual(f.writes,[a.key]); assert.equal(f.objects.has(ptr),false);
  f.objects.get(a.key).bytes = Buffer.from('wrong');
  await assert.rejects(f.publish(),/Invalid existing catalog blob/); assert.equal(f.objects.has(ptr),false);
  f.objects.get(a.key).bytes = Buffer.from('a');
  await f.publish(); assert.deepEqual(f.writes,[a.key,ptr]);
  f.artifact('b',2);
  await assert.rejects(f.publish({source:B,store:{get:f.store.get,put(k,b,o){
    if(k === ptr) f.objects.get(ptr).etag = '"concurrent"';
    f.store.put(k,b,o);
  }}}),/Precondition failed/);
  assert.equal(JSON.parse(f.objects.get(ptr).bytes).revision,a.revision);
});

test('S3 adapter uses fixed bucket/host and conditional writes, distinguishes missing object from missing bucket', t => {
  const dir = temp(t), calls=[];
  const env = { MODEL_CATALOG_ACCOUNT_ID:'1'.repeat(32), AWS_ACCESS_KEY_ID:'fixture',AWS_SECRET_ACCESS_KEY:'fixture-secret' };
  let fail = null, listed = true;
  const store = r2Store(dir, env, (cmd,args,opts) => {
    calls.push({cmd,args});
    assert.equal(cmd,'aws'); assert.ok(args.includes('propr-model-catalog')); assert.ok(!args.includes('fixture-secret'));
    assert.equal(opts.env.AWS_EC2_METADATA_DISABLED,'true');
    assert.ok(args.includes('https://'+'1'.repeat(32)+'.r2.cloudflarestorage.com'));
    if (args[1] === 'list-objects-v2') {
      assert.equal(args[args.indexOf('--prefix')+1],ptr); assert.ok(args.includes('--no-paginate'));
      assert.equal(args[args.indexOf('--max-keys')+1],'1'); assert.ok(!args.includes('--key'));
      return JSON.stringify({Name:'propr-model-catalog',Prefix:ptr,MaxKeys:1,IsTruncated:false,
        KeyCount:Number(listed),Contents:listed ? [{Key:ptr}] : []});
    }
    assert.equal(args[args.indexOf('--key')+1],ptr);
    if (fail) { const e = Error(); e.stderr = `An error occurred (${fail}) when calling the GetObject operation: test`; throw e; }
    if(args[1] === 'get-object') { writeFileSync(args.at(-1),'ok'); return '{"ETag":"\\"ab\\"","Metadata":{"source":"a"}}'; }
    return '{}';
  });
  assert.equal(store.get(ptr,2048).bytes.toString(),'ok');
  store.put(ptr,Buffer.from('x'),{create:true,source:A,cache:'no-store'});
  assert.ok(calls.at(-1).args.includes('--if-none-match'));
  store.put(ptr,Buffer.from('y'),{etag:'"ab"',source:B,cache:'no-store'});
  assert.ok(calls.at(-1).args.includes('--if-match'));
  assert.throws(() => store.put(ptr,Buffer.from('z'),{}),/Unconditional/);
  fail='NoSuchBucket'; assert.throws(() => store.get(ptr,2048),/failed/);
  fail='AccessDenied'; assert.throws(() => store.get(ptr,2048),/failed/);
  fail='NoSuchKey'; assert.throws(() => store.get(ptr,2048),/failed.*NoSuchKey/);
  listed=false; assert.equal(store.get(ptr,2048),null); assert.equal(calls.at(-1).args[1],'list-objects-v2');
});

const testCredentials = { MODEL_CATALOG_ACCOUNT_ID:'1'.repeat(32), AWS_ACCESS_KEY_ID:'fixture',AWS_SECRET_ACCESS_KEY:'fixture-secret' };

test('only an authenticated, complete exact-prefix listing can establish absence', t => {
  const page = {Name:'propr-model-catalog',Prefix:ptr,MaxKeys:1,IsTruncated:false,KeyCount:0};
  const dir = temp(t);
  for (const invalid of [null, [], {}, '', { ...page, Name:'another' }, { ...page, Prefix:'models/' },
    { ...page, MaxKeys:0 }, { ...page, IsTruncated:true }, { ...page, IsTruncated:undefined },
    { ...page, NextContinuationToken:'next' }, { ...page, NextToken:'next' }, { ...page, StartAfter:ptr },
    { ...page, CommonPrefixes:[{Prefix:ptr}] }, { ...page, KeyCount:'0' }, { ...page, KeyCount:undefined },
    { ...page, Contents:null }, { ...page, KeyCount:1 }, { ...page, Contents:[{Key:ptr}] },
    { ...page, KeyCount:1, Contents:[{Key:ptr+'-copy'}] }, { ...page, KeyCount:1, Contents:[null] }]) {
    const store=r2Store(dir,testCredentials,(_cmd,args) => {
      assert.equal(args[1],'list-objects-v2'); return JSON.stringify(invalid);
    });
    assert.throws(() => store.get(ptr,2048),/invalid CLI response|unexpected listing/);
  }
  assert.equal(r2Store(dir,testCredentials,() => JSON.stringify(page)).get(ptr,2048),null);
});

test('listing failures produce only bounded action-specific diagnostics, never initialize', t => {
  const dir = temp(t);
  for (const [failure,label] of [
    [{stderr:'An error occurred (AccessDenied) when calling the ListObjectsV2 operation: fixture-secret'},'AccessDenied'],
    [{stderr:'aws: [ERROR]: An error occurred (NoSuchBucket) when calling the ListObjectsV2 operation: x'},'NoSuchBucket'],
    [{stderr:'An error occurred (SignatureDoesNotMatch) when calling the ListObjectsV2 operation (reached max retries: 0): x'},'SignatureDoesNotMatch'],
    [{status:254,stderr:'An error occurred (private-value) when calling the ListObjectsV2 operation: x'},'service-error'],
    [{status:254,stderr:'An error occurred (404) when calling the GetObject operation: x'},'service-error'],
    [{status:255,stderr:'could not connect: fixture-secret'},'cli-or-transport-error'],
    [{code:'ETIMEDOUT',stderr:'fixture-secret'},'timeout'], [{code:'ENOENT'},'aws-cli-not-found'],
    [{status:252},'cli-usage'], [{status:253},'cli-configuration'], [{},'unclassified-cli-failure'],
  ]) {
    const store = r2Store(dir,testCredentials,() => { throw Object.assign(Error('fixture-secret'),failure); });
    assert.throws(() => store.get(ptr,2048), {message:`R2 list-objects-v2 failed for ${ptr} (${label}); promotion stopped`});
  }
});

test('production publisher entry point bootstraps an empty fake R2 and then verifies a no-op, offline', t => {
  const f = fixture(t), repo = temp(t), bin = temp(t), x = f.artifact('first published catalog',1);
  // Real Git repo and history; the fixed production fetch is redirected to this
  // repo only by the fixture shim. The subprocess has no real tokens or AWS CLI.
  const git=(...args) => execFileSync('git',args,{cwd:repo,stdio:'pipe',encoding:'utf8'}).trim();
  git('init','-b','main');
  mkdirSync(join(repo,'scripts/model-catalog'),{recursive:true}); writeFileSync(join(repo,'scripts/model-catalog/input'),'a');
  git('add','.'); git('-c','user.name=Fixture','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','commit','-m','seed');
  const source=git('rev-parse','HEAD');
  writeFileSync(join(bin,'git'), `#!${process.execPath}
const {execFileSync}=require('node:child_process'); let args=process.argv.slice(2);
if (args[0]==='fetch') {
  if (args.join(' ')!=='fetch --quiet --no-tags https://github.com/integry/propr.git refs/heads/main') process.exit(21);
  args=['fetch','--quiet','--no-tags','.','refs/heads/main'];
}
execFileSync('git',args,{stdio:'inherit',env:{...process.env,PATH:${JSON.stringify(process.env.PATH)}}});
`,{mode:0o755});
  const aws=join(bin,'aws'); cpSync(join(root,'test/fixtures/model-catalog/aws.cjs'),aws);
  const text=readFileSync(aws,'utf8').replace('#!/usr/bin/env node','#!'+process.execPath);
  writeFileSync(aws,text); chmodSync(aws,0o755);
  const publish=() => execFileSync(process.execPath,[join(root,'scripts/model-catalog/publish.mjs'),f.dir],
    {cwd:repo,encoding:'utf8',stdio:'pipe',env:{...testCredentials,PATH:bin+':'+process.env.PATH,GITHUB_SHA:source,
      GITHUB_REPOSITORY:'integry/propr',GITHUB_REF:'refs/heads/main',GITHUB_EVENT_NAME:'workflow_dispatch',
      MODEL_CATALOG_REPO_READ_TOKEN:'synthetic-fixture-token'}});
  assert.equal(publish().trim(),'Published '+x.revision);
  assert.equal(publish().trim(),'Catalog already current');
  const writes=readFileSync(join(bin,'writes'),'utf8').trim().split('\n');
  assert.deepEqual(writes,[x.key,ptr]);
});

test('workflow checks every model source, no production authority in build, opt-in protected main only', () => {
  const yaml = readFileSync(join(root,'.github/workflows/model-catalog.yml'),'utf8');
  const [build,publish] = yaml.split('\n  publish:\n');
  for(const path of [...sources,...validationSources]) assert.equal(build.split(path).length,2);
  assert.doesNotMatch(build.slice(build.indexOf('  push:'),build.indexOf('  workflow_dispatch:')), /paths:/);
  assert.match(publish,/needs.build.outputs.required == 'true'/);
  assert.match(build,/contents: read/); assert.doesNotMatch(build,/secrets\.|contents: write|pull_request_target/);
  assert.match(publish,/needs: build/); assert.match(publish,/environment: model-catalog-production/);
  assert.match(publish,/github\.repository == 'integry\/propr'/); assert.match(publish,/github\.ref == 'refs\/heads\/main'/);
  assert.match(publish,/MODEL_CATALOG_PUBLISH_ENABLED == 'true'/); assert.doesNotMatch(publish,/npm (ci|install)|wrangler|secrets: inherit/);
  assert.match(publish,/cancel-in-progress: false/);
  assert.ok(yaml.match(/uses: [^\s]+@[a-f0-9]{40}/g).length === yaml.match(/uses: /g).length);
});
