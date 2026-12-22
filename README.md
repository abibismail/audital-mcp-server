# @audital/mcp-server

Official Model Context Protocol (MCP) stdio server for **[Audital](https://audital.ai)** — an independent runtime gate, post-action verifier, and Ed25519 receipt layer for AI agents.

## What Audital Does

Audital sits between AI agents and production systems (payments, databases, repos, CRMs):

- **Pre-action policy gate:** Evaluates `proposed_action` deterministically before execution and halts policy-violating or destructive calls.
- **Post-action verification:** Independently reads back real downstream state and compares it against `expected_state` and `reported_outcome` to catch silent failures behind HTTP `200 OK`.
- **Offline cryptographic receipts:** Seals every verification run with an AWS KMS Ed25519 signature (`receipt_id`).

## Ownership & Affiliation

This repository is maintained under the personal GitHub account **`abibismail`** by the founder of **Audital Consulting Limited** (`audital.ai`). It is the official MCP server published on npm as `@audital/mcp-server`.

## Documentation & Links

- **Setup & Tool Reference:** https://audital.ai/docs#agents
- **Full API Documentation:** https://audital.ai/docs
- **Machine-Readable MCP Manifest:** https://audital.ai/api/mcp-manifest
- **Pricing & Plan Limits:** https://audital.ai/pricing
- **Security & Trust:** https://audital.ai/trust

## Authentication, Pricing & Data Sent to `api.audital.ai`

- **How to get `AUDITAL_API_KEY`:** Create a workspace at https://audital.ai/register?plan=observe and generate an API key (`ak_...`) in workspace settings.
- **Free vs. Paid Access:** New workspaces can start in **7-day free Observe Mode (1,000 runs, no credit card required)**. Paid plans start at \$20/mo (20,000 verified runs/mo, with a 7-day / 1,000-run card-required Stripe trial to unlock active blocking and auto-remediation). Full details at https://audital.ai/pricing.
- **Data sent to `api.audital.ai`:** Only the arguments passed to `audital_check` (`workflow`, `expected_state`, `reported_outcome`, `proposed_action`, `readback_params`, and optional `idempotency_key`) plus your `AUDITAL_API_KEY` header over HTTPS. Data is hosted in AWS `eu-west-2` and is never used to train foundation models.

## Setup

Requires Node.js 18+.

### Claude Code

```bash
claude mcp add audital -e AUDITAL_API_KEY=$AUDITAL_API_KEY -- npx -y @audital/mcp-server
```

### Cursor and Other MCP Clients (`mcp.json`)

```json
{
  "mcpServers": {
    "audital": {
      "command": "npx",
      "args": ["-y", "@audital/mcp-server"],
      "env": {
        "AUDITAL_API_KEY": "ak_..."
      }
    }
  }
}
```

### Environment Variables

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `AUDITAL_API_KEY` | required | Workspace API key (`ak_...`) from https://audital.ai |
| `AUDITAL_API_URL` | `https://api.audital.ai/api/v1` | Audital API base URL |
| `AUDITAL_FAILURE_POLICY` | `fail_open` | Set to `fail_closed` to block execution if Audital is unreachable |
| `AUDITAL_TIMEOUT_MS` | `10000` | HTTP request timeout in milliseconds |

## Tool Reference: `audital_check`

Checks an agent action against deterministic policy rules (`pre_action`) or independent downstream readback (`post_action`) before the agent reports success.

### Inputs

| Parameter | Type | Required | Description |
| :--- | :--- | :--- | :--- |
| `workflow` | `string` | Yes | Audital workflow key (for example, `"stripe-refunds"`). |
| `expected_state` | `object` | No | `post_action`: fields that must hold in the real downstream system. |
| `reported_outcome` | `any` | No | `post_action`: what the agent claims happened. |
| `proposed_action` | `object` | No | `pre_action`: the action the agent is about to execute. |
| `readback_params` | `Record<string, string>` | No | Placeholder values for the workflow readback URL (for example, `{"refund_id": "re_123"}`). |
| `idempotency_key` | `string` | No | Stable key for retries of the same action so checks are never double-charged. |

Unknown input properties are rejected (`additionalProperties: false`).

### Outputs (`structuredContent` + text summary)

| Field | Type | Meaning |
| :--- | :--- | :--- |
| `proceed` | `boolean` | `true` when the agent may continue or report success; `false` when the action is blocked or failed verification — the agent must stop and report the diff instead of claiming success. |
| `verdict` | `"VERIFIED" \| "DISCREPANCY_DETECTED" \| "NEEDS_VERIFICATION" \| null` | Verification status (definitions below). |
| `decision` | `object \| null` | Policy decision object (e.g., `{ "action": "allow" \| "warn" \| "block" }`). |
| `run_id` | `string \| null` | Unique Audital verification run identifier. |
| `receipt_id` | `string \| null` | Offline-verifiable Ed25519 receipt ID (`https://audital.ai/r/<receipt_id>`). |
| `warning` | `string \| null` | Populated when running degraded under `fail_open` if Audital is unreachable. |
| `diff` | `array` | Field-by-field comparison entries between expected and observed state. |
| `missing_provenance` | `array` | Fields that could not be backed by independent downstream evidence. |

### Meaning of `proceed` and Verdicts

- **`proceed: true` / `proceed: false`:** Primary control signal for the calling agent. If `proceed` is `false`, do not execute the proposed action (in `pre_action` workflows) and do not report success to the user (in `post_action` workflows); surface the returned `diff` instead.
- **`VERIFIED`:** Independent readback confirmed real downstream state matches `expected_state`.
- **`DISCREPANCY_DETECTED`:** Real downstream state disagreed with `expected_state` or `reported_outcome` (e.g., a silent failure behind HTTP `200 OK`). Treat as failed.
- **`NEEDS_VERIFICATION`:** The run could not yet be confirmed against independent downstream evidence (for example, missing provenance, pending asynchronous evaluation in observe mode, or unreachable readback target). Always treat `NEEDS_VERIFICATION` as **unverified**, never as confirmed success.

## License

MIT
