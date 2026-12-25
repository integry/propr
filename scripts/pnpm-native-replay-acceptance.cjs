'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { gunzipSync, gzipSync } = require('node:zlib');
const { spawn } = require('node:child_process');
const http = require('node:http');
const assert = require('node:assert/strict');
const os = require('node:os');

const expected = '8N2oWA8O6UgcXHmh2Se5Fk8sR46QmSrSaLuyRlpzaYQ5HWMz0sMnkTV4soBK8zR0ylVLopwEqLEwYKcXZ1rjrA==';
const scratch = '/scratch';
const toolRoot = path.join(scratch, 'tool');
const packageName = 'propr-pnpm-warm-reuse-fixture';
const packageVersion = '1.0.0';
const indexText = 'module.exports = "synthetic seed fixture";\n';
const sentinel = path.join(scratch, 'lifecycle-script-ran');
const field = (buffer) => {
  const end = buffer.indexOf(0);
  if (end >= 0) assert.ok(buffer.subarray(end).every(byte => byte === 0));
  // Same literal USTAR field policy as the production non-extracting inspector.
  const literal = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(end < 0 ? buffer : buffer.subarray(0, end));
  assert.ok(!literal.includes('\uFEFF'));
  return literal;
};
const octal = (buffer) => {
  const text = buffer.toString('ascii').replace(/[\x00 ]+$/, '').replace(/^ +/, '');
  assert.match(text, /^[0-7]+$/);
  const number = parseInt(text, 8);
  assert.ok(Number.isSafeInteger(number) && number >= 0);
  return number;
};
// This test-only program is deliberately not a host-side tool installer.
function requireSandbox() {
  assert.equal(process.env.PROPR_PNPM_NATIVE_FIXTURE, '1');
  assert.equal(process.geteuid(), 1000);
  assert.equal(process.execPath, '/usr/local/bin/node');
  assert.ok(Object.keys(process.env).every(key => ['PATH', 'HOME', 'LANG', 'PROPR_PNPM_NATIVE_FIXTURE'].includes(key)));
  assert.ok(Object.values(os.networkInterfaces()).flat().every(address => address && address.internal));
  assert.ok(!fs.existsSync('/var/run/docker.sock') && !fs.existsSync('/run/docker.sock'));
  const mounts = fs.readFileSync('/proc/self/mountinfo', 'utf8').trim().split('\n').map(line => line.split(' '));
  const rootMount = mounts.find(fields => fields[4] === '/');
  const scratchMount = mounts.find(fields => fields[4] === scratch);
  assert.ok(rootMount && rootMount[5].split(',').includes('ro'));
  assert.ok(scratchMount && scratchMount[scratchMount.indexOf('-') + 1] === 'tmpfs');
  for (const option of ['rw', 'nodev', 'nosuid', 'noexec']) assert.ok(scratchMount[5].split(',').includes(option));
  const stat = fs.statSync(scratch), stats = fs.statfsSync(scratch);
  assert.equal(stat.uid, 1000);
  assert.equal(stat.mode & 0o777, 0o700);
  assert.ok(stats.blocks * stats.bsize <= 256 * 1024 * 1024 && stats.files <= 20000);
  assert.deepEqual(fs.readdirSync(scratch), [], 'test scratch must be empty');
}
async function verifiedTool() {
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    assert.ok(length <= 16 * 1024 * 1024);
    chunks.push(chunk);
  }
  const input = Buffer.concat(chunks, length);
  assert.equal(crypto.createHash('sha512').update(input).digest('base64'), expected);
  const archive = gunzipSync(input, { maxOutputLength: 64 * 1024 * 1024 });
  assert.equal(archive.length % 512, 0);
  fs.mkdirSync(toolRoot, { mode: 0o700 });
  const seen = new Set();
  let end = false, offset = 0;
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512);
    offset += 512;
    if (header.every(byte => byte === 0)) {
      assert.ok(archive.length - offset >= 512 && archive.subarray(offset).every(byte => byte === 0));
      end = true;
      break;
    }
    assert.ok(header.subarray(257, 263).equals(Buffer.from('ustar\0')) && header.subarray(263, 265).equals(Buffer.from('00')));
    const checksum = [...header].reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
    assert.equal(octal(header.subarray(148, 156)), checksum);
    assert.ok(header[156] === 48 || header[156] === 0);
    assert.equal(field(header.subarray(157, 257)), '');
    const size = octal(header.subarray(124, 136));
    assert.ok(octal(header.subarray(100, 108)) <= 0o777);
    const prefix = field(header.subarray(345, 500));
    const name = (prefix ? prefix + '/' : '') + field(header.subarray(0, 100));
    const parts = name.split('/');
    assert.ok(parts.length > 1 && parts[0] === 'package' && parts.every(part => part && part !== '.' && part !== '..' && !/[\\:\x00-\x1f\x7f]/.test(part)));
    assert.ok(!seen.has(name) && seen.size < 5000 && offset + size <= archive.length);
    seen.add(name);
    const output = path.join(toolRoot, ...parts.slice(1));
    assert.ok(output.startsWith(toolRoot + '/'));
    fs.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
    fs.writeFileSync(output, archive.subarray(offset, offset + size), { flag: 'wx', mode: 0o600 });
    const padded = Math.ceil(size / 512) * 512;
    assert.ok(offset + padded <= archive.length && archive.subarray(offset + size, offset + padded).every(byte => byte === 0));
    offset += padded;
  }
  assert.ok(end);
  const manifest = JSON.parse(fs.readFileSync(path.join(toolRoot, 'package.json'), 'utf8'));
  assert.equal(manifest.name, 'pnpm');
  assert.equal(manifest.version, '10.12.1');
  assert.equal(manifest.bin.pnpm, 'bin/pnpm.cjs');
  const executable = path.join(toolRoot, 'bin/pnpm.cjs');
  assert.ok(fs.statSync(executable).isFile());
  console.log('Verified tool extracted inside private sandbox:', seen.size, 'regular files;', archive.length, 'inflated bytes; version', manifest.version);
  return executable;
}
function tarEntry(name, text) {
  const data = Buffer.from(text);
  const header = Buffer.alloc(512);
  header.write(name, 0);
  header.write('0000644\0', 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(data.length.toString(8).padStart(11, '0') + '\0', 124);
  header.write('00000000000\0', 136);
  header.fill(32, 148, 156);
  header.write('0', 156);
  header.write('ustar\0', 257);
  header.write('00', 263);
  header.write([...header].reduce((a,b)=>a+b,0).toString(8).padStart(6,'0')+'\0 ',148);
  return Buffer.concat([header,data,Buffer.alloc((512-data.length%512)%512)]);
}
const packageManifest = {name: packageName, version: packageVersion, main:'index.js',
  scripts:{postinstall:`node -e "require('fs').writeFileSync('${sentinel}','unexpected')"`}};
const tarball = gzipSync(Buffer.concat([tarEntry('package/package.json',JSON.stringify(packageManifest)),tarEntry('package/index.js',indexText),Buffer.alloc(1024)]));
const integrity = 'sha512-' + crypto.createHash('sha512').update(tarball).digest('base64');
const tarPath = `/${packageName}/-/${packageName}-${packageVersion}.tgz`;
function makeWorkspace(name, tarballUrl) {
  const directory=path.join(scratch,name);
  fs.mkdirSync(directory,{mode:0o700});
  fs.writeFileSync(path.join(directory,'package.json'),JSON.stringify({name:'propr-replay-fixture-workspace',private:true,version:'1.0.0',packageManager:'pnpm@10.12.1',dependencies:{[packageName]:packageVersion}}),{flag:'wx',mode:0o600});
  const lock= {
    lockfileVersion:'9.0',settings:{autoInstallPeers:true,excludeLinksFromLockfile:false},
    importers:{'.':{dependencies:{[packageName]:{specifier:packageVersion,version:packageVersion}}}},
    packages:{[`${packageName}@${packageVersion}`]:{resolution:{integrity,...(tarballUrl?{tarball:tarballUrl}:{})}}},
    snapshots:{[`${packageName}@${packageVersion}`]:{}},
  };
  fs.writeFileSync(path.join(directory,'pnpm-lock.yaml'),JSON.stringify(lock,null,2)+'\n',{flag:'wx',mode:0o600});
  return directory;
}
function runPnpm(bin, cwd, args, registry) {
  const env = {
    PATH:'/usr/local/bin:/usr/bin:/bin',HOME:path.join(scratch,'home'),USER:'node',LOGNAME:'node',LANG:'C.UTF-8',CI:'true',
    XDG_CACHE_HOME:path.join(scratch,'cache'),PNPM_HOME:path.join(scratch,'pnpm-home'),COREPACK_ENABLE_NETWORK:'0',
    npm_config_registry:registry,npm_config_userconfig:'/dev/null',npm_config_globalconfig:'/dev/null',
    npm_config_ignore_scripts:'true',npm_config_manage_package_manager_versions:'false',npm_config_update_notifier:'false',
    npm_config_fund:'false',npm_config_audit:'false',npm_config_verify_store_integrity:'true',npm_config_fetch_retries:'0',
    npm_config_fetch_timeout:'10000',npm_config_color:'false',
  };
  fs.mkdirSync(env.HOME,{recursive:true,mode:0o700});
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[bin,...args],{cwd,env,stdio:['ignore','pipe','pipe']});
    let output='', size=0, killed=false;
    const collect=chunk=>{size+=chunk.length;if(size>65536){killed=true;child.kill('SIGKILL');return;}output+=chunk.toString('utf8');};
    child.stdout.on('data',collect);child.stderr.on('data',collect);
    const timer=setTimeout(()=>{killed=true;child.kill('SIGKILL');},30000);
    child.once('error',error=>{clearTimeout(timer);reject(error);});
    child.once('close',(code,signal)=>{clearTimeout(timer);resolve({code,signal,killed,output:output.slice(-1200)});});
  });
}
async function withRegistry(run) {
  const seen=[];
  const server=http.createServer((request,response)=>{
    if (seen.length >= 16) { response.writeHead(429); response.end(); return; }
    seen.push(request.url);
    if(request.method!=='GET'){response.writeHead(405);response.end();return;}
    if(request.url===tarPath){response.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':tarball.length});response.end(tarball);return;}
    if(request.url===`/${packageName}` || request.url===`/${packageName}/${packageVersion}`){
      const registry=`http://127.0.0.1:${server.address().port}`;
      const meta={...packageManifest,dist:{integrity,tarball:registry+tarPath}};
      const body=Buffer.from(JSON.stringify(request.url.endsWith('/'+packageVersion)?meta:{name:packageName,'dist-tags':{latest:packageVersion},versions:{[packageVersion]:meta}}));
      response.writeHead(200,{'Content-Type':'application/json','Content-Length':body.length});response.end(body);return;
    }
    response.writeHead(404);response.end();
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const registry=`http://127.0.0.1:${server.address().port}`;
  try{return {result:await run(registry),seen};}
  finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
}
async function main(){
  requireSandbox();
  const bin=await verifiedTool();
  const version=await runPnpm(bin,toolRoot,['--version'],'https://registry.npmjs.org');
  assert.equal(version.code,0,version.output);assert.equal(version.output.trim(),'10.12.1');
  console.log('Pinned native pnpm executable version:',version.output.trim());
  const cold=makeWorkspace('cold-offline',undefined);
  const coldResult=await runPnpm(bin,cold,['install','--offline','--frozen-lockfile','--ignore-scripts','--store-dir',path.join(scratch,'cold-store')],'https://registry.npmjs.org');
  console.log('Cold offline control:',JSON.stringify(coldResult));
  assert.notEqual(coldResult.code,0,'empty store must not install offline');
  assert.match(coldResult.output,/ERR_PNPM_NO_OFFLINE_TARBALL/);
  let successes=0;
  for(const variant of ['explicit-loopback','integrity-only-local-registry']){
    const store=path.join(scratch,`store-${variant}`);
    const warmed=await withRegistry(async registry=>{
      const work=makeWorkspace(`warm-${variant}`,variant==='explicit-loopback'?registry+tarPath:undefined);
      return runPnpm(bin,work,['fetch','--ignore-scripts','--store-dir',store],registry);
    });
    console.log(`Warm ${variant} fetch:`,JSON.stringify(warmed));
    if(warmed.result.code!==0 || warmed.seen.filter(value=>value===tarPath).length!==1)continue;
    const restored=makeWorkspace(`fresh-${variant}`,undefined);
    const offline=await runPnpm(bin,restored,['install','--offline','--frozen-lockfile','--ignore-scripts','--store-dir',store],'https://registry.npmjs.org');
    console.log(`Fresh ${variant} official-registry offline install:`,JSON.stringify(offline));
    if(offline.code!==0 || !/reused 1, downloaded 0/.test(offline.output))continue;
    const installed=path.join(restored,'node_modules',packageName,'index.js');
    assert.ok(fs.realpathSync(installed).startsWith(scratch+'/'));
    assert.equal(fs.readFileSync(installed,'utf8'),indexText);
    assert.ok(!fs.existsSync(sentinel),'lifecycle scripts must not run');
    console.log(`VERIFIED native warm reuse: ${variant}; loopback requests=${warmed.seen.length}; fresh canonical-registry offline install succeeded; script sentinel absent`);
    successes++;
  }
  assert.ok(!fs.existsSync(sentinel));
  if(successes!==2)process.exitCode=2;
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
