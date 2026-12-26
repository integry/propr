import assert from 'node:assert/strict';
import { after, mock, test, type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import type { Response } from 'express';
import knex from 'knex';
import fs from 'fs-extra';
import type { FlatRequest } from '../requestTypes.js';
import { AttachmentContentValidationError } from '../../core/src/services/attachmentContentValidation.js';
import { up as migrate } from '../../core/src/db/migrations/20251216000000_initial_sqlite_schema.js';
import { installSqliteRetry } from '../../core/src/db/sqliteRetry.js';

const database = installSqliteRetry(knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true }));
await migrate(database);
after(() => database.destroy());
mock.module('../../core/src/db/connection.js', { namedExports: { db: database } });
const { AttachmentService } = await import('../../core/src/services/attachmentService.js');
import type { Attachment, MulterFile } from '../../core/src/services/attachmentService.js';
mock.module('@propr/core', { namedExports: { AttachmentContentValidationError, AttachmentService, parseExistingContextConfig: () => null } });
const { createDeleteAttachmentHandler } = await import('../routes/plannerHelpers/handlers/attachmentHandlers.js');

async function fixture(t: TestContext, owner = 'fixture-owner') {
  const root = await fs.mkdtemp(join(tmpdir(), 'propr-plan-files-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = randomUUID();
  await database('task_drafts').insert({ draft_id: id, user_id: owner, repository: 'fixture/repo' });
  return { root, id, owner, storageRoot: join(root, 'storage') };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function upload(f: Fixture, content: string, ownerId = f.owner): Promise<Attachment> {
  const temporary = join(f.root, randomUUID());
  await fs.writeFile(temporary, content);
  const file: MulterFile = {
    fieldname: 'file', originalname: 'notes.txt', encoding: '7bit', mimetype: 'text/plain',
    size: Buffer.byteLength(content), destination: f.root, filename: 'upload', path: temporary,
  };
  return AttachmentService.processUpload(file, f.id, {
    tempRoot: f.root, storageRoot: f.storageRoot, draftOwnerId: ownerId,
  });
}

async function list(f: Fixture): Promise<Attachment[]> {
  const row = await database('task_drafts').where({ draft_id: f.id }).first('attachments');
  return JSON.parse(row.attachments);
}

async function deleteThroughHandler(f: Fixture, attachment: Attachment, requester = f.owner) {
  let status: number | undefined;
  const response = {
    status(value: number) { status = value; return this; },
    send() { return this; }, json() { return this; },
  } as unknown as Response;
  const handler = createDeleteAttachmentHandler({
    verifyOwnership: async (id, user) => {
      const row = await database('task_drafts').where({ draft_id: id, user_id: user }).first('user_id');
      return row ? { authorized: true, draft: row } : { authorized: false, status: 403, error: 'Forbidden' };
    },
  });
  await handler({ params: { id: f.id, attachmentId: attachment.id }, user: { id: requester } } as unknown as FlatRequest, response);
  return status;
}

test('two actual delete handlers remove distinct entries without restoring a removed file', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const [a, b, keep] = [await upload(f, 'a'), await upload(f, 'b'), await upload(f, 'keep')];
  const remove = fs.remove.bind(fs);
  const paths = new Set([resolve(a.storedPath), resolve(b.storedPath)]);
  const both = Promise.withResolvers<void>();
  let reached = 0;
  t.mock.method(fs, 'remove', async (file: string) => {
    if (paths.has(resolve(file))) {
      reached++;
      if (reached === 2) both.resolve();
      await both.promise;
    }
    await remove(file);
  });
  assert.deepEqual(await Promise.all([deleteThroughHandler(f, a), deleteThroughHandler(f, b)]), [204, 204]);
  assert.deepEqual((await list(f)).map(attachment => attachment.id), [keep.id]);
  assert.equal(await fs.pathExists(resolve(a.storedPath)), false);
  assert.equal(await fs.pathExists(resolve(b.storedPath)), false);
  assert.equal(await fs.readFile(resolve(keep.storedPath), 'utf8'), 'keep');
});

test('an upload concurrent with a deletion keeps the fresh file and never restores the old entry', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const old = await upload(f, 'old');
  const keep = await upload(f, 'keep');
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const remove = fs.remove.bind(fs);
  t.mock.method(fs, 'remove', async (file: string) => {
    if (resolve(file) === resolve(old.storedPath)) {
      entered.resolve();
      await release.promise;
    }
    await remove(file);
  });
  const deletion = deleteThroughHandler(f, old);
  await entered.promise;
  let fresh: Attachment;
  try { fresh = await upload(f, 'fresh'); }
  finally { release.resolve(); }
  assert.equal(await deletion, 204);
  assert.deepEqual((await list(f)).map(attachment => attachment.id), [keep.id, fresh.id]);
  assert.equal(await fs.readFile(resolve(fresh.storedPath), 'utf8'), 'fresh');
  assert.equal(await fs.pathExists(resolve(old.storedPath)), false);
});

test('a rolled-back metadata write leaves the original files and list intact', async t => {
  const f = await fixture(t);
  const old = await upload(f, 'original');
  await database.raw("CREATE TRIGGER reject_attachment_change BEFORE UPDATE OF attachments ON task_drafts BEGIN SELECT RAISE(ABORT, 'fixture write rejected'); END");
  t.after(() => database.raw('DROP TRIGGER reject_attachment_change'));
  await assert.rejects(AttachmentService.deleteAttachment(f.id, old.id, f.owner), /fixture write rejected/);
  await assert.rejects(upload(f, 'uncommitted'), /fixture write rejected/);
  assert.deepEqual((await list(f)).map(attachment => attachment.id), [old.id]);
  assert.equal(await fs.readFile(resolve(old.storedPath), 'utf8'), 'original');
  assert.deepEqual(await fs.readdir(join(f.storageRoot, f.id)), [old.storedPath.split('/').at(-1)]);
});

test('a filesystem failure cannot leave a listed attachment pointing to a removed file', async t => {
  const f = await fixture(t);
  const old = await upload(f, 'original');
  const remove = fs.remove.bind(fs);
  t.mock.method(fs, 'remove', async (file: string) => {
    if (resolve(file) !== resolve(old.storedPath)) return remove(file);
    await remove(file);
    throw new Error('fixture unlink error after removal');
  });
  await assert.rejects(AttachmentService.deleteAttachment(f.id, old.id, f.owner), /fixture unlink error/);
  assert.deepEqual(await list(f), []);
  assert.equal(await fs.pathExists(resolve(old.storedPath)), false);
});

test('owner changes and another account cannot mutate an attachment list or its files', async t => {
  const f = await fixture(t);
  const other = await fixture(t, 'other-owner');
  const old = await upload(f, 'first');
  const keep = await upload(other, 'second');
  assert.equal(await deleteThroughHandler(f, old, other.owner), 403);
  await assert.rejects(AttachmentService.deleteAttachment(f.id, old.id, other.owner), /Draft not found/);
  await assert.rejects(upload(f, 'other account', other.owner), /Draft not found/);
  await database('task_drafts').where({ draft_id: f.id }).update({ user_id: 'changed-owner' });
  await assert.rejects(AttachmentService.deleteAttachment(f.id, old.id, f.owner), /Draft not found/);
  assert.deepEqual((await list(f)).map(attachment => attachment.id), [old.id]);
  assert.deepEqual((await list(other)).map(attachment => attachment.id), [keep.id]);
  assert.equal(await fs.readFile(resolve(old.storedPath), 'utf8'), 'first');
  assert.equal(await fs.readFile(resolve(keep.storedPath), 'utf8'), 'second');
});

test('a competing existing final path is not overwritten or removed by rollback', async t => {
  const f = await fixture(t);
  const open = fs.open.bind(fs);
  let competingPath = '';
  t.mock.method(fs, 'open', async (file: string, flags: string) => {
    if (flags === 'wx' && resolve(file).startsWith(resolve(f.storageRoot) + '/')) {
      competingPath = file;
      await fs.writeFile(file, 'pre-existing fixture');
    }
    return open(file, flags);
  });
  await assert.rejects(upload(f, 'upload content'), { code: 'EEXIST' });
  assert.ok(competingPath);
  assert.equal(await fs.readFile(competingPath, 'utf8'), 'pre-existing fixture');
  assert.deepEqual(await list(f), []);
});

test('two concurrent uploads retain both new files and the existing entry', async t => {
  const f = await fixture(t);
  const old = await upload(f, 'old');
  const [a, b] = await Promise.all([upload(f, 'a'), upload(f, 'b')]);
  assert.deepEqual((await list(f)).map(attachment => attachment.id).sort(), [old.id, a.id, b.id].sort());
  assert.equal(await fs.readFile(resolve(a.storedPath), 'utf8'), 'a');
  assert.equal(await fs.readFile(resolve(b.storedPath), 'utf8'), 'b');
});

test('image processing can write to its exclusively reserved output', async t => {
  const f = await fixture(t);
  const { default: sharp } = await import('sharp');
  const temporary = join(f.root, 'fixture-image.png');
  await sharp({ create: { width: 2, height: 2, channels: 3, background: '#ffffff' } }).png().toFile(temporary);
  const file: MulterFile = {
    fieldname: 'file', originalname: 'fixture.png', encoding: '7bit', mimetype: 'image/png',
    size: (await fs.stat(temporary)).size, destination: f.root, filename: 'upload', path: temporary,
  };
  const attachment = await AttachmentService.processUpload(file, f.id, {
    tempRoot: f.root, storageRoot: f.storageRoot, draftOwnerId: f.owner,
  });
  assert.equal((await sharp(resolve(attachment.storedPath)).metadata()).format, 'webp');
  assert.deepEqual((await list(f)).map(entry => entry.id), [attachment.id]);
});
