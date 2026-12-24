#!/usr/bin/env node
// Disposable S3 CLI double used only by the catalog publisher subprocess test.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const [service, action, ...args] = process.argv.slice(2);
const value = arg => args[args.indexOf(arg) + 1];
const bucket = 'propr-model-catalog';
assert.equal(service, 's3api');
assert.equal(value('--bucket'), bucket);
assert.equal(value('--endpoint-url'), 'https://' + '1'.repeat(32) + '.r2.cloudflarestorage.com');
assert.equal(process.env.AWS_REGION, 'auto');
assert.equal(process.env.AWS_SECRET_ACCESS_KEY, 'fixture-secret');
assert.equal(process.env.MODEL_CATALOG_REPO_READ_TOKEN, undefined);
const key = value(action === 'list-objects-v2' ? '--prefix' : '--key');
assert.match(key, /^models\/v1\/(manifest|catalog-[0-9a-f]{64})\.json$/);
const path = join(__dirname, key.split('/').pop());
const emit = obj => console.log(JSON.stringify(obj));
if (action === 'list-objects-v2') {
  assert.ok(args.includes('--no-paginate') && !args.includes('--key'));
  assert.equal(value('--max-keys'), '1');
  const present = fs.existsSync(path);
  emit({ Name:bucket, Prefix:key, MaxKeys:1, IsTruncated:false, KeyCount:Number(present),
    ...(present ? { Contents:[{ Key:key }] } : {}) });
} else if (action === 'get-object') {
  const entry = JSON.parse(fs.readFileSync(path));
  fs.writeFileSync(args.at(-1), Buffer.from(entry.body, 'base64'));
  emit({ ETag:'"ab"', Metadata:{ source:entry.source } });
} else {
  assert.equal(action, 'put-object');
  assert.ok(args.includes('--if-none-match') && !args.includes('--if-match'));
  assert.equal(value('--if-none-match'), '*');
  fs.writeFileSync(path, JSON.stringify({
    body:fs.readFileSync(value('--body')).toString('base64'), source:value('--metadata').slice('source='.length),
  }), { flag:'wx' });
  fs.appendFileSync(join(__dirname,'writes'), key + '\n');
  emit({ETag:'"ab"'});
}
