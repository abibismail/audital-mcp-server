'use strict';
// @audital/mcp-server — a thin MCP (Model Context Protocol) server over stdio exposing one tool,
// `audital_check`, so Claude Code, Cursor and any MCP agent can verify an action in ~2 minutes:
//
//   claude mcp add audital -e AUDITAL_API_KEY=ak_... -- npx -y @audital/mcp-server
//
// Zero dependencies: newline-delimited JSON-RPC 2.0 on stdin/stdout (the MCP stdio transport),
// implementing initialize, ping, tools/list and tools/call. Logs go to stderr only. The API key is
// read from the environment and never echoed. Calls go through @audital/sdk, so the workflow's
// failure_policy applies (fail_open -> warning; fail_closed -> tool error).
const { createClient, AuditalUnavailable, AuditalError } = require('@audital/sdk');

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_INFO = { name: 'audital', version: '1.0.0' };

const TOOL = Object.freeze({
  name: 'audital_check',
  title: 'Verify an action with Audital',
  description:
    'Check an agent action against independent evidence before reporting success. ' +
    'post_action workflows: send expected_state (what should now be true), reported_outcome (what the agent claims) and readback_params; Audital reads the real system back. ' +
    'pre_action workflows: send proposed_action BEFORE executing; a BLOCKED result means do not perform it. ' +
    'Result verdicts: VERIFIED | DISCREPANCY_DETECTED | NEEDS_VERIFICATION. If proceed is false, stop and report the diff to the user instead of claiming success.',
  inputSchema: {
    type: 'object',
    properties: {
      workflow: { type: 'string', description: 'Audital workflow key, e.g. "stripe-refunds"' },
      expected_state: { type: 'object', description: 'post_action: fields that must hold in the real system' },
      reported_outcome: { description: 'post_action: what the agent claims happened' },
      proposed_action: { type: 'object', description: 'pre_action: the action about to be executed' },
      readback_params: { type: 'object', additionalProperties: { type: 'string' }, description: 'Values for the workflow readback URL placeholders, e.g. {"refund_id":"re_123"}' },
      idempotency_key: { type: 'string', description: 'Stable key for retries of the same action (never double-charged)' },
    },
    required: ['workflow'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
});

function summarize(r) {
  if (r.degraded) return `Audital unavailable — proceeding under fail_open (${r.warning}). The action is NOT verified.`;
  const ev = r.evaluation;
  if (!ev) return `Audital accepted the run (${r.status ?? 'PENDING'}) in observe mode; the verdict will be recorded asynchronously (run ${r.run_id}). Do not report this as verified.`;
  const bad = (ev.diff || []).filter(d => d.kind !== 'match');
  const lines = [`verdict: ${ev.verdict} · decision: ${r.decision ? r.decision.action : 'n/a'} · proceed: ${r.proceed}`, ev.summary];
  for (const d of bad.slice(0, 10)) lines.push(`- ${d.explanation}`);
  if (ev.missing_provenance && ev.missing_provenance.length) lines.push('missing provenance: ' + ev.missing_provenance.map(m => m.field).join(', '));
  if (r.receipt_id) lines.push(`receipt: ${r.receipt_id}`);
  return lines.join('\n');
}

function createServer({ client, write, log = () => {} }) {
  let initialized = false;
  const reply = (id, result) => write({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } });

  async function handle(msg) {
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      if (msg && msg.id !== undefined) fail(msg.id, -32600, 'Invalid Request');
      return;
    }
    const { id, method, params } = msg;
    const isNotification = id === undefined;
    switch (method) {
      case 'initialize': {
        const requested = params && params.protocolVersion;
        initialized = true;
        return reply(id, {
          protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: 'Call audital_check before telling the user an action succeeded. Treat NEEDS_VERIFICATION as unverified and DISCREPANCY_DETECTED as failed.',
        });
      }
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return undefined;
      case 'ping':
        return isNotification ? undefined : reply(id, {});
      case 'tools/list':
        return reply(id, { tools: [TOOL] });
      case 'tools/call': {
        if (!initialized) return fail(id, -32002, 'Server not initialized');
        if (!params || params.name !== TOOL.name) return fail(id, -32602, 'Unknown tool');
        const a = params.arguments || {};
        if (typeof a.workflow !== 'string' || !a.workflow) return reply(id, { isError: true, content: [{ type: 'text', text: 'workflow is required' }] });
        const allowed = ['workflow', 'expected_state', 'reported_outcome', 'proposed_action', 'readback_params', 'idempotency_key'];
        const unknown = Object.keys(a).filter(k => !allowed.includes(k));
        if (unknown.length) return reply(id, { isError: true, content: [{ type: 'text', text: 'unknown arguments: ' + unknown.join(', ') }] });
        const { idempotency_key: idempotencyKey, ...input } = a;
        try {
          const r = await client.check({ ...input, ...(idempotencyKey ? { idempotencyKey } : {}) });
          const structured = { proceed: r.proceed, verdict: r.verdict ?? null, decision: r.decision ?? null, run_id: r.run_id ?? null, receipt_id: r.receipt_id ?? null, warning: r.warning ?? null, diff: r.evaluation ? r.evaluation.diff : [], missing_provenance: r.evaluation ? r.evaluation.missing_provenance : [] };
          return reply(id, { content: [{ type: 'text', text: summarize(r) }], structuredContent: structured, isError: false });
        } catch (e) {
          const msgText = e instanceof AuditalUnavailable
            ? `Audital unavailable and this workflow is fail_closed (${e.code}). Do NOT proceed with the action.`
            : e instanceof AuditalError ? `Audital rejected the request (${e.code}): ${e.message}` : 'Audital check failed.';
          log('audital_check error: ' + (e && e.code ? e.code : 'ERROR'));
          return reply(id, { isError: true, content: [{ type: 'text', text: msgText }] });
        }
      }
      default:
        return isNotification ? undefined : fail(id, -32601, 'Method not found: ' + method);
    }
  }
  return { handle };
}

function runStdio({ env = process.env, stdin = process.stdin, stdout = process.stdout, stderr = process.stderr } = {}) {
  const log = s => stderr.write('[audital-mcp] ' + s + '\n');
  let client;
  try {
    client = createClient({ apiKey: env.AUDITAL_API_KEY, baseUrl: env.AUDITAL_API_URL || undefined, failurePolicy: env.AUDITAL_FAILURE_POLICY || 'fail_open', timeoutMs: Number(env.AUDITAL_TIMEOUT_MS) || 10000 });
  } catch (e) {
    log('configuration error: ' + e.message + ' (set AUDITAL_API_KEY)');
    process.exitCode = 2;
    return null;
  }
  const server = createServer({ client, write: m => stdout.write(JSON.stringify(m) + '\n'), log });
  let buf = '';
  stdin.setEncoding('utf8');
  stdin.on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n'); continue; }
      Promise.resolve(server.handle(msg)).catch(() => log('handler crashed'));
    }
  });
  return server;
}

module.exports = { createServer, runStdio, TOOL, PROTOCOL_VERSIONS };
