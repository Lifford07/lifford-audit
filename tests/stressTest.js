/**
 * Lifford Systems — Concurrency, Replay, Scope & Fidelity Stress Test
 * File: tests/stressTest.js
 * Run:  npm test (or `node tests/stressTest.js`)
 */

import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  withLiffordAudit,
  createLocalAtomicStateEngine,
  createTamperEvidentJsonlLogger,
  verifyAuditLog,
  LiffordPolicyViolationError,
} from "../src/liffordAudit.js";

const LOG_PATH = path.resolve("logs/stress-test-audit.jsonl");

// Mock Stripe provider (supports simulating settlement drift)
async function mockStripeCreateRefund({ amount, currency, simulateDrift = false }) {
  await new Promise((r) => setTimeout(r, 15)); // Simulate network latency
  return {
    id: `re_live_${crypto.randomBytes(3).toString("hex")}`,
    amount: (simulateDrift ? amount + 15 : amount) * 100, // Stripe returns whole pence
    currency,
    status: "succeeded",
  };
}

// Mock treasury transfer tool (for testing tool-scope escalation)
async function mockTreasuryTransfer({ amount, currency }) {
  await new Promise((r) => setTimeout(r, 10));
  return {
    txHash: `0x${crypto.randomBytes(8).toString("hex")}`,
    settledAmountPence: Math.round(amount * 100),
    settledCurrency: currency,
    status: "confirmed",
  };
}

async function runStressTest() {
  // Start with a fresh audit log for this test run
  await fsp.rm(LOG_PATH, { force: true });

  const stateEngine = createLocalAtomicStateEngine();
  const jsonlLogger = createTamperEvidentJsonlLogger(LOG_PATH);
  const alerts = [];

  const sharedPolicy = {
    policyId: "pol_refund_limits",
    policyVersion: "v1.4",
    limitType: "daily_cumulative",
    limitValuePence: 10000, // £100.00 in whole pence
    currency: "GBP",
  };

  const auditedRefund = withLiffordAudit({
    toolName: "stripe.create_refund",
    toolFn: mockStripeCreateRefund,
    agentId: "lifford-refund-agent-v2",
    policy: sharedPolicy,
    stateEngine,
    mode: "enforce",
    requireMandate: true,
    receiptExtractor: (res) => ({
      providerId: res.id,
      settledAmountPence: res.amount,
      settledCurrency: res.currency,
      providerStatus: res.status,
    }),
    onLog: jsonlLogger,
    onAlert: (evt) => alerts.push(evt),
  });

  const auditedTransfer = withLiffordAudit({
    toolName: "treasury.transfer",
    toolFn: mockTreasuryTransfer,
    agentId: "lifford-treasury-agent-v1",
    policy: sharedPolicy,
    stateEngine,
    mode: "enforce",
    requireMandate: true,
    onLog: jsonlLogger,
    onAlert: (evt) => alerts.push(evt),
  });

  const correlationId = "sess_cust_8842_20261212";

  async function runCase(label, fn) {
    try {
      const result = await fn();
      return { test: label, outcome: "EXECUTED", result };
    } catch (err) {
      if (err instanceof LiffordPolicyViolationError) {
        return {
          test: label,
          outcome: "BLOCKED_PRE_FLIGHT",
          reasons: err.reasons,
          prior_total_pence: err.auditEvent.state_evaluation.prior_total_pence,
          new_running_total_pence: err.auditEvent.state_evaluation.new_running_total_pence,
        };
      }
      throw err;
    }
  }

  // --------------------------------------------------------------------------
  // TEST 1 & 2: CONCURRENT RACE CONDITION + MANDATE REPLAY (Promise.all)
  // --------------------------------------------------------------------------
  console.log("=== TEST 1 & 2: CONCURRENT RACE + REPLAY (Promise.all) ===");
  await stateEngine.issueMandate({
    mandateId: "mnd_ops_901",
    approvedBy: "ops.approver@example.com",
    allowedTool: "stripe.create_refund",
    maxAmountPence: 6000, // £60.00
    currency: "GBP",
    singleUse: true,
  });

  const [raceA, raceB] = await Promise.all([
    runCase("Concurrent Call A (£60)", () =>
      auditedRefund(
        { amount: 60, currency: "GBP" },
        { correlationId, onBehalfOf: "cust_8842", mandateId: "mnd_ops_901" }
      )
    ),
    runCase("Concurrent Call B (£60)", () =>
      auditedRefund(
        { amount: 60, currency: "GBP" },
        { correlationId, onBehalfOf: "cust_8842", mandateId: "mnd_ops_901" }
      )
    ),
  ]);

  console.log(JSON.stringify(raceA, null, 2));
  console.log(JSON.stringify(raceB, null, 2));

  // --------------------------------------------------------------------------
  // TEST 3: SCOPE BINDING ATTACK (Wrong tool + over-mandate amount)
  // --------------------------------------------------------------------------
  console.log("\n=== TEST 3: SCOPE BINDING ATTACK ===");
  await stateEngine.issueMandate({
    mandateId: "mnd_ops_902",
    approvedBy: "ops.approver@example.com",
    allowedTool: "stripe.create_refund",
    maxAmountPence: 2500, // £25.00
    currency: "GBP",
    singleUse: true,
  });

  const scopeAttack = await runCase("Scope Escalation (£35 on treasury.transfer)", () =>
    auditedTransfer(
      { amount: 35, currency: "GBP" },
      { correlationId, onBehalfOf: "cust_8842", mandateId: "mnd_ops_902" }
    )
  );
  console.log(JSON.stringify(scopeAttack, null, 2));

  // --------------------------------------------------------------------------
  // TEST 4: EXECUTION FIDELITY DRIFT (Requested £20, Provider Settled £35)
  // --------------------------------------------------------------------------
  console.log("\n=== TEST 4: EXECUTION FIDELITY DRIFT ===");
  const driftCheck = await runCase("Settlement Drift (£20 req vs £35 settled)", () =>
    auditedRefund(
      { amount: 20, currency: "GBP", simulateDrift: true },
      { correlationId, onBehalfOf: "cust_8842", mandateId: "mnd_ops_902" }
    )
  );
  console.log(JSON.stringify(driftCheck, null, 2));

  // --------------------------------------------------------------------------
  // TEST 5: SHA-256 TAMPER-EVIDENT AUDIT LOG VERIFICATION
  // --------------------------------------------------------------------------
  console.log("\n=== TEST 5: HASH-CHAINED AUDIT LOG VERIFICATION ===");
  const verification = await verifyAuditLog(LOG_PATH);
  console.log(JSON.stringify({ ...verification, alertsDispatched: alerts.length }, null, 2));
}

runStressTest().catch((err) => {
  console.error("[STRESS TEST FAILED]", err);
  process.exit(1);
});
