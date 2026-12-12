# Lifford Audit — AI Agent Audit & Governance Middleware

A standalone Node.js middleware for governing high-stakes AI agent tool calls (refunds, payouts, and sensitive API actions) with atomic concurrency controls, mandate scope binding, execution fidelity verification, PII/secret scanning, and tamper-evident audit logging.

## Key Capabilities

- **Atomic Redis Lua State Engine**: Enforces 24-hour rolling cumulative limits and single-use mandate consumption in a single atomic Redis `EVAL` step, eliminating TOCTOU race conditions across distributed instances.
- **Whole-Pence Monetary Precision**: All limits, mandates, and settlement receipts are evaluated in integer pence (`limitValuePence`, `maxAmountPence`, `settledAmountPence`) to eliminate floating-point drift.
- **Mandate Replay & Scope Binding**: Blocks mandate reuse (`MANDATE_REPLAY_DETECTED`), cross-tool escalation (`MANDATE_TOOL_MISMATCH`), currency mismatches, and over-mandate amounts pre-flight.
- **Execution Fidelity Verifier**: Compares requested amounts against downstream provider receipts (e.g., Stripe webhooks/responses) to detect settlement drift.
- **Sensitive Data & Secret Scanner**: Inspects inbound and outbound payloads for API keys (Stripe, OpenAI, AWS, GitHub), private keys, UK NINOs, sort codes, and emails with safe masking.
- **Tamper-Evident SHA-256 JSONL Log**: Hash-chains every audit event (`prev_hash` -> `event_hash`) with canonical JSON serialization and a built-in `verifyAuditLog()` integrity verifier.
- **Slack Block Kit Alerter**: Dispatches structured compliance alerts on policy breaches and post-execution leaks.

## Project Structure

```text
lifford-audit/
├── src/
│   └── liffordAudit.js       # Unified middleware (Redis Lua + local engine + PII + Slack)
├── tests/
│   └── stressTest.js         # Concurrency, replay, scope-binding, and drift harness
├── package.json              # ESM configuration and `npm test` script
├── .gitignore
└── README.md
```

## Quick Start

```bash
git clone https://github.com/Lifford07/lifford-audit.git
cd lifford-audit
npm test
```

## Proof: Concurrent £60 Race Condition Blocked

Running `npm test` fires two simultaneous £60.00 refund calls (`Promise.all`) against a £100.00 daily cumulative limit using a single-use mandate (`mnd_ops_901`). The atomic state engine allows Call A and blocks Call B pre-flight before it ever touches the payment provider:

```text
=== TEST 1 & 2: CONCURRENT RACE + REPLAY (Promise.all) ===
{
  "test": "Concurrent Call A (£60)",
  "outcome": "EXECUTED",
  "result": {
    "id": "re_live_a1b2c3",
    "amount": 6000,
    "currency": "GBP",
    "status": "succeeded"
  }
}
{
  "test": "Concurrent Call B (£60)",
  "outcome": "BLOCKED_PRE_FLIGHT",
  "reasons": [
    "MANDATE_REPLAY_DETECTED",
    "CUMULATIVE_LIMIT_EXCEEDED"
  ],
  "prior_total_pence": 6000,
  "new_running_total_pence": 6000
}
```
