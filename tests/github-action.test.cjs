'use strict';
// .github/actions/audital-gate: action.yml shape + gate.cjs behaviour against a mock API.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');

const DIR = path.join(__dirname, '..', '..', '..', '.github', 'actions', 'audital-gate');
const KEY = 'ak_0123456789ab_' + 'C'.repeat(43);

test('action.yml parses and declares the composite step with every input wired', () => {
  const r = spawnSync('ruby', ['-ryaml', '-rjson', '-e', 'puts JSON.generate(YAML.safe_load(File.read(ARGV[0])))', path.join(DIR, 'action.yml')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const a = JSON.parse(r.stdout);
  assert.equal(a.runs.using, 'composite');
  assert.equal(a.runs.steps[0].run, 'node "$GITHUB_ACTION_PATH/gate.cjs"');
  for (const input of Object.keys(a.inputs)) {
    const envName = input === 'api-key' ? 'AUDITAL_API_KEY' : 'INPUT_' + input.toUpperCase().replace(/-/g, '_');
    assert.equal(a.runs.steps[0].env[envName], '${{ inputs.' + input + ' }}', input);
  }
  assert.deepEqual(Object.keys(a.outputs).sort(), ['decision', 'receipt-id', 'run-id', 'verdict']);
  assert.equal(a.inputs['failure-policy'].default, 'fail_closed');
  // No workflow in this repository uses the action.
  const wfDir = path.join(DIR, '..', '..', 'workflows');
  for (const f of fs.readdirSync(wfDir)) assert.ok(!fs.readFileSync(path.join(wfDir, f), 'utf8').includes('audital-gate'), f);
});

async function api(status, body) {
  const seen = [];
  const s = http.createServer((req, res) => { let b = ''; req.on('data', c => { b += c; }); req.on('end', () => { seen.push({ headers: req.headers, body: JSON.parse(b) }); res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); }); });
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  return { url: 'http://127.0.0.1:' + s.address().port + '/api/v1', seen, close: () => new Promise(r => { s.closeAllConnections(); s.close(r); }) };
}
function gate(inputs) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-'));
  const outFile = path.join(tmp, 'out'); const sumFile = path.join(tmp, 'sum');
  fs.writeFileSync(outFile, ''); fs.writeFileSync(sumFile, '');
  const p = spawn(process.execPath, [path.join(DIR, 'gate.cjs')], { env: { PATH: process.env.PATH, GITHUB_OUTPUT: outFile, GITHUB_STEP_SUMMARY: sumFile, GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '1', AUDITAL_API_KEY: KEY, INPUT_WORKFLOW: 'github-deploys', INPUT_EXPECTED_STATE: '{"0":{"state":"success"}}', ...inputs } });
  let stdout = '';
  p.stdout.on('data', d => { stdout += d; });
  return new Promise(resolve => p.on('exit', code => resolve({ code, stdout, outputs: fs.readFileSync(outFile, 'utf8'), summary: fs.readFileSync(sumFile, 'utf8') })));
}
const VIEW = (verdict, action) => ({ run_id: 'run_1', receipt_id: 'rcpt_' + 'b'.repeat(32), verdict, decision: { action }, evaluation: { summary: verdict === 'VERIFIED' ? 'All 1 expected fields matched' : '1 of 1 checks failed', diff: [{ path: '0.state', kind: 'mismatch', explanation: '0.state: expected "success"; readback observed "failure"' }] } });

test('BLOCKED fails the job with the diff in the step summary; key is masked', async () => {
  const a = await api(409, { success: false, error: { code: 'BLOCKED', message: 'x' }, data: VIEW('DISCREPANCY_DETECTED', 'block') });
  const r = await gate({ INPUT_API_URL: a.url });
  assert.equal(r.code, 1);
  assert.match(r.stdout, /::error title=Audital gate::BLOCKED/);
  assert.match(r.stdout, new RegExp('::add-mask::' + KEY));
  assert.match(r.summary, /0\.state/);
  assert.match(r.outputs, /verdict=DISCREPANCY_DETECTED/);
  assert.match(r.outputs, /receipt-id=rcpt_b{32}/);
  assert.equal(a.seen[0].headers['idempotency-key'], 'gh-42-1-github-deploys');
  assert.deepEqual(a.seen[0].body, { workflow: 'github-deploys', expected_state: { 0: { state: 'success' } } });
  await a.close();
});

test('VERIFIED passes; fail-on discrepancy/unverified tighten the gate in warn mode', async () => {
  const ok = await api(200, { success: true, data: VIEW('VERIFIED', 'allow') });
  assert.equal((await gate({ INPUT_API_URL: ok.url })).code, 0);
  await ok.close();
  const warn = await api(200, { success: true, data: { ...VIEW('DISCREPANCY_DETECTED', 'warn'), warning: '1 of 1 checks failed' } });
  assert.equal((await gate({ INPUT_API_URL: warn.url })).code, 0);
  assert.equal((await gate({ INPUT_API_URL: warn.url, INPUT_FAIL_ON: 'discrepancy' })).code, 1);
  await warn.close();
  const nv = await api(200, { success: true, data: VIEW('NEEDS_VERIFICATION', 'warn') });
  assert.equal((await gate({ INPUT_API_URL: nv.url, INPUT_FAIL_ON: 'discrepancy' })).code, 0);
  assert.equal((await gate({ INPUT_API_URL: nv.url, INPUT_FAIL_ON: 'unverified' })).code, 1);
  await nv.close();
});

test('unreachable / 5xx / 402 follow failure-policy (fail_closed default)', async () => {
  assert.equal((await gate({ INPUT_API_URL: 'http://127.0.0.1:1/api/v1', INPUT_TIMEOUT_MS: '500' })).code, 1);
  assert.equal((await gate({ INPUT_API_URL: 'http://127.0.0.1:1/api/v1', INPUT_TIMEOUT_MS: '500', INPUT_FAILURE_POLICY: 'fail_open' })).code, 0);
  for (const [status, code] of [[503, 'VERIFICATION_UNAVAILABLE'], [402, 'INSUFFICIENT_CREDIT'], [429, 'DAILY_CAP']]) {
    const a = await api(status, { success: false, error: { code, message: 'x' } });
    assert.equal((await gate({ INPUT_API_URL: a.url })).code, 1, code);
    assert.equal((await gate({ INPUT_API_URL: a.url, INPUT_FAILURE_POLICY: 'fail_open' })).code, 0, code);
    await a.close();
  }
});

test('input validation fails fast without calling the API', async () => {
  for (const env of [{ AUDITAL_API_KEY: 'sk_live_x' }, { INPUT_WORKFLOW: '' }, { INPUT_EXPECTED_STATE: '{bad' }, { INPUT_FAIL_ON: 'maybe' }]) {
    const r = await gate({ INPUT_API_URL: 'http://127.0.0.1:1/api/v1', ...env });
    assert.equal(r.code, 1, JSON.stringify(env));
  }
});
