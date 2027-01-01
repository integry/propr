import { after, test } from 'node:test';
import { closeConnection } from '@propr/core';
import assert from 'node:assert/strict';
import type { Request } from 'express';
import { externalPlanIssueRequest } from '../routes/planExternalIssueAccess.js';

after(async () => closeConnection());

const route = 'GET /repos/{owner}/{repo}/issues/{issue_number}';
const params = { owner: 'other', repo: 'repo', issue_number: 12 };
const req = { user: { id: 'fixture-user' } } as Request;

test('REST foreign dependency lookup needs configured repository and actual caller grant', async () => {
  const calls: string[] = [];
  let enabled = false, allowed = false;
  const request = externalPlanIssueRequest(req, {
    loadRepos: (async () => [{ name: 'other/repo', enabled }]) as never,
    resolveToken: async got => { assert.equal(got, req); calls.push('token'); return 'synthetic'; },
    verifyAccess: async (target, token) => { assert.equal(target, 'other/repo'); assert.equal(token, 'synthetic'); calls.push('verify'); if (!allowed) throw Error('denied'); },
    requestWithToken: async (token, got, args) => { assert.equal(token, 'synthetic'); assert.equal(got, route); assert.deepEqual(args, params); calls.push('read'); return { data: { id: 120, state: 'closed' } }; },
  });
  await assert.rejects(request(route, params), /not configured/);
  assert.deepEqual(calls, []);
  enabled = true;
  await assert.rejects(request(route, params), /denied/);
  assert.deepEqual(calls, ['token', 'verify']);
  allowed = true;
  assert.deepEqual(await request(route, params), { data: { id: 120, state: 'closed' } });
  assert.deepEqual(calls, ['token', 'verify', 'token', 'verify', 'read']);
  await assert.rejects(request('POST /repos/{owner}/{repo}/issues', params), /not configured/);
  assert.equal(calls.length, 5);
});
