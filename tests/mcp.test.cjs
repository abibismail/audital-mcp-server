'use strict';
// Drives the real stdio binary with newline-delimited JSON-RPC, against a mock Audital API.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

const KEY = 'ak_0123456789ab_' + 'B'.repeat(43);
const BIN = path.join(__dirname, '..', 'bin', 'audital-mcp.cjs');

async function mockApi(handler) {
  const seen = [];
  const s = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => { seen.push({ headers: req.headers, body: body ? JSON.parse(body) : null }); handler(req, res, body); });
  });
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  return { url: 'http://127.0.0.1:' + s.address().port + '/api/v1', seen, close: () => new Promise(r => { s.closeAllConnections(); s.close(r); }) };
}

function session(env) {
  const p = spawn(process.execPath, [BIN], { env: { PATH: process.env.PATH, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  const waiters = new Map();
  let stderr = '';
  p.stderr.on('data', d => { stderr += d; });
  p.stdout.on('data', d => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      const w = waiters.get(msg.id);
      if (w) { waiters.delete(msg.id); w(msg); }
    }
  });
  let next = 1;
  const call = (method, params) => new Promise(resolve => { const id = next++; waiters.set(id, resolve); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  const raw = (line, id) => new Promise(resolve => { waiters.set(id, resolve); p.stdin.write(line + '\n'); });
  const notify = (method, params) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  return { call, raw, notify, close: () => { p.stdin.end(); p.kill(); }, stderr: () => stderr, proc: p };
}

const json = (status, body) => (req, res) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };

test('initialize, tools/list and the audital_check schema', async () => {
  const api = await mockApi(json(200, {}));
  const s = session({ AUDITAL_API_KEY: KEY, AUDITAL_API_URL: api.url });
  const init = await s.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.deepEqual(init.result.serverInfo, { name: 'audital', version: '1.0.0' });
  assert.ok(init.result.capabilities.tools);
  s.notify('notifications/initialized');
  const list = await s.call('tools/list', {});
  assert.equal(list.result.tools.length, 1);
  const tool = list.result.tools[0];
  assert.equal(tool.name, 'audital_check');
  assert.deepEqual(tool.inputSchema.required, ['workflow']);
  assert.equal((await s.call('ping')).result && true, true);
  assert.equal((await s.call('resources/list')).error.code, -32601);
  assert.equal((await s.raw('{not json', null)).error.code, -32700);
  s.close();
  await api.close();
});

test('audital_check: BLOCKED discrepancy returns proceed=false with the diff; key never echoed', async () => {
  const api = await mockApi(json(409, { success: false, error: { code: 'BLOCKED', message: '1 of 3 checks failed' }, data: {
    run_id: 'run_1', verdict: 'DISCREPANCY_DETECTED', decision: { action: 'block', would_block: true, reason: 'discrepancy_detected' }, receipt_id: 'rcpt_' + 'a'.repeat(32), failure_policy: 'fail_closed',
    evaluation: { verdict: 'DISCREPANCY_DETECTED', summary: '1 of 3 checks failed', diff: [{ path: 'status', kind: 'mismatch', explanation: 'status: expected "succeeded"; agent reported "succeeded"; readback observed "failed"' }], missing_provenance: [] } } }));
  const s = session({ AUDITAL_API_KEY: KEY, AUDITAL_API_URL: api.url });
  await s.call('initialize', { protocolVersion: '2025-06-18' });
  const r = await s.call('tools/call', { name: 'audital_check', arguments: { workflow: 'stripe-refunds', expected_state: { status: 'succeeded' }, reported_outcome: { status: 'succeeded' }, readback_params: { refund_id: 're_1' }, idempotency_key: 'k1' } });
  assert.equal(r.result.isError, false);
  assert.equal(r.result.structuredContent.proceed, false);
  assert.equal(r.result.structuredContent.verdict, 'DISCREPANCY_DETECTED');
  assert.match(r.result.content[0].text, /proceed: false/);
  assert.match(r.result.content[0].text, /readback observed "failed"/);
  assert.equal(api.seen[0].headers.authorization, 'Bearer ' + KEY);
  assert.equal(api.seen[0].headers['idempotency-key'], 'k1');
  assert.deepEqual(api.seen[0].body, { workflow: 'stripe-refunds', expected_state: { status: 'succeeded' }, reported_outcome: { status: 'succeeded' }, readback_params: { refund_id: 're_1' } });
  assert.ok(!JSON.stringify(r).includes(KEY));
  assert.ok(!s.stderr().includes(KEY));
  s.close();
  await api.close();
});

test('audital_check: unreachable API under fail_open warns; under fail_closed it is a tool error telling the agent not to proceed', async () => {
  const open = session({ AUDITAL_API_KEY: KEY, AUDITAL_API_URL: 'http://127.0.0.1:1/api/v1', AUDITAL_TIMEOUT_MS: '500' });
  await open.call('initialize', {});
  const r1 = await open.call('tools/call', { name: 'audital_check', arguments: { workflow: 'w', expected_state: { a: 1 } } });
  assert.equal(r1.result.structuredContent.proceed, true);
  assert.match(r1.result.content[0].text, /NOT verified/);
  open.close();
  const closed = session({ AUDITAL_API_KEY: KEY, AUDITAL_API_URL: 'http://127.0.0.1:1/api/v1', AUDITAL_TIMEOUT_MS: '500', AUDITAL_FAILURE_POLICY: 'fail_closed' });
  await closed.call('initialize', {});
  const r2 = await closed.call('tools/call', { name: 'audital_check', arguments: { workflow: 'w', expected_state: { a: 1 } } });
  assert.equal(r2.result.isError, true);
  assert.match(r2.result.content[0].text, /Do NOT proceed/);
  closed.close();
});

test('validation: unknown tool, missing workflow, unknown arguments, call before initialize', async () => {
  const api = await mockApi(json(200, {}));
  const s = session({ AUDITAL_API_KEY: KEY, AUDITAL_API_URL: api.url });
  assert.equal((await s.call('tools/call', { name: 'audital_check', arguments: { workflow: 'w' } })).error.code, -32002);
  await s.call('initialize', {});
  assert.equal((await s.call('tools/call', { name: 'other', arguments: {} })).error.code, -32602);
  assert.equal((await s.call('tools/call', { name: 'audital_check', arguments: {} })).result.isError, true);
  assert.match((await s.call('tools/call', { name: 'audital_check', arguments: { workflow: 'w', readback: {} } })).result.content[0].text, /unknown arguments: readback/);
  assert.equal(api.seen.length, 0);
  s.close();
  await api.close();
});

test('missing API key exits 2 with a stderr hint', async () => {
  const p = spawn(process.execPath, [BIN], { env: { PATH: process.env.PATH } });
  let err = '';
  p.stderr.on('data', d => { err += d; });
  const code = await new Promise(r => p.on('exit', r));
  assert.equal(code, 2);
  assert.match(err, /AUDITAL_API_KEY/);
});
