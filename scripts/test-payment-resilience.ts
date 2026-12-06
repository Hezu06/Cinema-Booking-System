import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { arch, platform } from "node:os";
import { performance } from "node:perf_hooks";
import type { PaymentQueryResult } from "../src/business/interfaces/payment.interface.js";
import { VnpayGateway } from "../src/data-access/gateways/vnpay.gateway.js";
import { CircuitState } from "../src/data-access/resilience/circuit-breaker.js";

const HASH_SECRET = "payment-resilience-test-secret";
const TMN_CODE = "TESTCODE";
const RESPONSE_SIGNATURE_FIELDS = [
  "vnp_ResponseId",
  "vnp_Command",
  "vnp_ResponseCode",
  "vnp_Message",
  "vnp_TmnCode",
  "vnp_TxnRef",
  "vnp_Amount",
  "vnp_BankCode",
  "vnp_PayDate",
  "vnp_TransactionNo",
  "vnp_TransactionType",
  "vnp_TransactionStatus",
  "vnp_OrderInfo",
  "vnp_PromotionCode",
  "vnp_PromotionAmount",
] as const;

const SCENARIOS = [
  "success",
  "failed-final",
  "pending",
  "query-not-found",
  "invalid-signature",
  "http-400",
  "retry-429-once",
  "retry-503-twice",
  "network-drop-once",
  "slow-first-response",
  "sustained-slow-response",
  "sustained-503",
] as const;

type Scenario = (typeof SCENARIOS)[number];
type EvaluationProfile = "G0" | "G1" | "G2";

interface ScenarioExpectation {
  outcome: PaymentQueryResult["outcome"];
  attemptsPerOperation?: number | undefined;
  dependencyCalls?: ((iterations: number) => number) | undefined;
}

const EXPECTATIONS: Record<EvaluationProfile, Record<Scenario, ScenarioExpectation>> = {
  G0: {
    "success": { outcome: "SUCCESS", attemptsPerOperation: 1 },
    "failed-final": { outcome: "FINAL_FAILURE", attemptsPerOperation: 1 },
    "pending": { outcome: "UNKNOWN", attemptsPerOperation: 1 },
    "query-not-found": { outcome: "NOT_FOUND", attemptsPerOperation: 1 },
    "invalid-signature": { outcome: "UNKNOWN", attemptsPerOperation: 1 },
    "http-400": { outcome: "UNKNOWN", attemptsPerOperation: 1 },
    "retry-429-once": { outcome: "UNKNOWN", attemptsPerOperation: 1 },
    "retry-503-twice": { outcome: "UNKNOWN", attemptsPerOperation: 1 },
    "network-drop-once": { outcome: "UNKNOWN", attemptsPerOperation: 1 },
    "slow-first-response": { outcome: "SUCCESS", attemptsPerOperation: 1 },
    "sustained-slow-response": { outcome: "SUCCESS", attemptsPerOperation: 1 },
    "sustained-503": { outcome: "UNKNOWN", attemptsPerOperation: 1 },
  },
  G1: {
    "success": { outcome: "SUCCESS", attemptsPerOperation: 1 },
    "failed-final": { outcome: "FINAL_FAILURE", attemptsPerOperation: 1 },
    "pending": { outcome: "UNKNOWN", attemptsPerOperation: 1 },
    "query-not-found": { outcome: "NOT_FOUND", attemptsPerOperation: 1 },
    "invalid-signature": { outcome: "UNKNOWN", attemptsPerOperation: 1 },
    "http-400": { outcome: "UNKNOWN", attemptsPerOperation: 1 },
    "retry-429-once": { outcome: "SUCCESS", attemptsPerOperation: 2 },
    "retry-503-twice": { outcome: "SUCCESS", attemptsPerOperation: 3 },
    "network-drop-once": { outcome: "SUCCESS", attemptsPerOperation: 2 },
    "slow-first-response": { outcome: "SUCCESS", attemptsPerOperation: 2 },
    "sustained-slow-response": {
      outcome: "UNKNOWN",
      attemptsPerOperation: 3,
    },
    "sustained-503": { outcome: "UNKNOWN", attemptsPerOperation: 3 },
  },
  G2: {
    "success": { outcome: "SUCCESS", attemptsPerOperation: 1 },
    "failed-final": { outcome: "FINAL_FAILURE", attemptsPerOperation: 1 },
    "pending": { outcome: "UNKNOWN", attemptsPerOperation: 1 },
    "query-not-found": { outcome: "NOT_FOUND", attemptsPerOperation: 1 },
    "invalid-signature": { outcome: "UNKNOWN", attemptsPerOperation: 1 },
    "http-400": { outcome: "UNKNOWN", attemptsPerOperation: 1 },
    "retry-429-once": { outcome: "SUCCESS", attemptsPerOperation: 2 },
    "retry-503-twice": { outcome: "SUCCESS", attemptsPerOperation: 3 },
    "network-drop-once": { outcome: "SUCCESS", attemptsPerOperation: 2 },
    "slow-first-response": { outcome: "SUCCESS", attemptsPerOperation: 2 },
    "sustained-slow-response": {
      outcome: "UNKNOWN",
      dependencyCalls: () => 9,
    },
    "sustained-503": {
      outcome: "UNKNOWN",
      dependencyCalls: () => 9,
    },
  },
};

const BENCHMARK_MODE = process.argv.includes("--benchmark");
const PROFILE = (process.env.PAYMENT_RESILIENCE_PROFILE ?? "G0").toUpperCase() as EvaluationProfile;
const ITERATIONS = positiveInteger(
  process.env.PAYMENT_BENCHMARK_ITERATIONS,
  BENCHMARK_MODE ? 100 : 5,
);
const WARMUP_ITERATIONS = positiveInteger(process.env.PAYMENT_BENCHMARK_WARMUP, 3);
const SLOW_RESPONSE_MS = positiveInteger(process.env.PAYMENT_MOCK_SLOW_RESPONSE_MS, 300);

// Keep profiles deterministic regardless of the developer's .env. G0 represents
// the pre-resilience baseline (one call and no short timeout); G1/G2 add bounded
// timeout + retry, while only G2 enables the circuit breaker.
process.env.VNPAY_QUERY_TIMEOUT_MS = PROFILE === "G0" ? "1000" : "150";
process.env.VNPAY_QUERY_MAX_ATTEMPTS = PROFILE === "G0" ? "1" : "3";
process.env.VNPAY_QUERY_RETRY_BASE_MS = "1";
process.env.VNPAY_QUERY_RETRY_MAX_MS = "4";
process.env.VNPAY_QUERY_TOTAL_DEADLINE_MS = PROFILE === "G0" ? "1200" : "500";
process.env.VNPAY_BREAKER_ENABLED = PROFILE === "G2" ? "true" : "false";
process.env.VNPAY_BREAKER_TIMEOUT_MS = "1250";
process.env.VNPAY_BREAKER_ERROR_THRESHOLD = "50";
process.env.VNPAY_BREAKER_RESET_TIMEOUT_MS = "80";
process.env.VNPAY_BREAKER_VOLUME_THRESHOLD = "3";
process.env.VNPAY_BREAKER_ROLLING_WINDOW_MS = "1000";

function positiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value ?? fallback);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function sign(values: string[]): string {
  return createHmac("sha512", HASH_SECRET).update(values.join("|"), "utf8").digest("hex");
}

async function readJson(request: IncomingMessage): Promise<Record<string, string>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, string>;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

function percentile(values: number[], fraction: number): number {
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1);
  return sorted[index] ?? 0;
}

function buildResponse(
  request: Record<string, string>,
  transactionStatus: string,
  responseCode = "00",
) {
  const payload: Record<string, string> = {
    vnp_ResponseId: `R${request.vnp_RequestId?.slice(1) ?? "0"}`,
    vnp_Command: "querydr",
    vnp_ResponseCode: responseCode,
    vnp_Message: "Query successful",
    vnp_TmnCode: TMN_CODE,
    vnp_TxnRef: request.vnp_TxnRef ?? "",
    vnp_Amount: "15000000",
    vnp_BankCode: "NCB",
    vnp_PayDate: "20261205123000",
    vnp_TransactionNo: "14567890",
    vnp_TransactionType: "01",
    vnp_TransactionStatus: transactionStatus,
    vnp_OrderInfo: request.vnp_OrderInfo ?? "",
    vnp_PromotionCode: "",
    vnp_PromotionAmount: "",
  };
  payload.vnp_SecureHash = sign(RESPONSE_SIGNATURE_FIELDS.map((field) => payload[field] ?? ""));
  return payload;
}

function verifyRequest(request: IncomingMessage, body: Record<string, string>): void {
  assert.equal(request.method, "POST");
  assert.equal(request.headers["content-type"], "application/json");
  assert.equal(body.vnp_Command, "querydr");
  assert.equal(body.vnp_TmnCode, TMN_CODE);
  assert.match(body.vnp_RequestId ?? "", /^[a-f0-9]{32}$/);
  assert.equal(body.vnp_SecureHash, sign([
    body.vnp_RequestId ?? "",
    body.vnp_Version ?? "",
    body.vnp_Command ?? "",
    body.vnp_TmnCode ?? "",
    body.vnp_TxnRef ?? "",
    body.vnp_TransactionDate ?? "",
    body.vnp_CreateDate ?? "",
    body.vnp_IpAddr ?? "",
    body.vnp_OrderInfo ?? "",
  ]));
}

function createGateway(queryUrl: string): VnpayGateway {
  process.env.VNPAY_QUERY_URL = queryUrl;
  const gateway = new VnpayGateway({
    tmnCode: TMN_CODE,
    hashSecret: HASH_SECRET,
    paymentUrl: "https://example.test/pay",
    returnUrl: "https://example.test/return",
  });
  assert.equal(gateway.isConfigured(), true, "VNPAY mock gateway must be configured");
  return gateway;
}

type BreakerProbe = {
  getMetrics(): {
    state: string;
    failedCalls: number;
    rejectedCalls: number;
  };
  getState(): string;
};

function breakerOf(gateway: VnpayGateway): BreakerProbe | undefined {
  return (gateway as unknown as { breaker?: BreakerProbe }).breaker;
}

async function main(): Promise<void> {
  assert(PROFILE in EXPECTATIONS, `Unsupported PAYMENT_RESILIENCE_PROFILE: ${PROFILE}`);

  let scenario: Scenario = "success";
  let dependencyCalls = 0;
  const attemptsByTxnRef = new Map<string, number>();
  const server = createServer(async (request, response) => {
    dependencyCalls++;
    const body = await readJson(request);
    verifyRequest(request, body);

    const txnRef = body.vnp_TxnRef ?? "";
    const attempt = (attemptsByTxnRef.get(txnRef) ?? 0) + 1;
    attemptsByTxnRef.set(txnRef, attempt);

    if (scenario === "http-400") {
      return sendJson(response, 400, { message: "invalid request" });
    }
    if (scenario === "retry-429-once" && attempt === 1) {
      return sendJson(response, 429, { message: "rate limited" });
    }
    if (scenario === "retry-503-twice" && attempt <= 2) {
      return sendJson(response, 503, { message: "temporarily unavailable" });
    }
    if (scenario === "sustained-503") {
      return sendJson(response, 503, { message: "dependency unavailable" });
    }
    if (scenario === "network-drop-once" && attempt === 1) {
      request.socket.destroy();
      return;
    }
    if (
      (scenario === "slow-first-response" && attempt === 1) ||
      scenario === "sustained-slow-response"
    ) {
      await new Promise((resolve) => setTimeout(resolve, SLOW_RESPONSE_MS));
    }

    const transactionStatus = scenario === "failed-final"
      ? "02"
      : scenario === "pending"
        ? "01"
        : "00";
    const payload = buildResponse(
      body,
      transactionStatus,
      scenario === "query-not-found" ? "91" : "00",
    );
    if (scenario === "invalid-signature") payload.vnp_SecureHash = "0".repeat(128);
    sendJson(response, 200, payload);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  const queryUrl = `http://127.0.0.1:${address.port}/querydr`;
  const results: Array<Record<string, unknown>> = [];

  try {
    const warmupGateway = createGateway(queryUrl);
    for (let iteration = 0; iteration < WARMUP_ITERATIONS; iteration++) {
      await warmupGateway.queryPayment({
        txnRef: `WARMUP${iteration}`,
        amount: 150_000,
        createdAt: new Date("2026-12-05T12:00:00+07:00"),
      });
    }

    for (const nextScenario of SCENARIOS) {
      scenario = nextScenario;
      dependencyCalls = 0;
      attemptsByTxnRef.clear();
      const gateway = createGateway(queryUrl);
      const latencies: number[] = [];
      const outcomeCounts = { SUCCESS: 0, FINAL_FAILURE: 0, UNKNOWN: 0, NOT_FOUND: 0 };
      const errorCodeCounts: Record<string, number> = {};

      for (let iteration = 0; iteration < ITERATIONS; iteration++) {
        const txnRef = `PAY${String(iteration).padStart(6, "0")}`;
        const startedAt = performance.now();
        const result = await gateway.queryPayment({
          txnRef,
          amount: 150_000,
          createdAt: new Date("2026-12-05T12:00:00+07:00"),
        });
        latencies.push(performance.now() - startedAt);
        outcomeCounts[result.outcome]++;
        // NOT_FOUND carries no callback payload by design: there is no transaction to
        // describe, only the gateway's "no such transaction" answer.
        if (result.outcome !== "UNKNOWN" && result.outcome !== "NOT_FOUND") {
          assert.equal(result.data.txnRef, txnRef);
        }
        const errorCode = (result as PaymentQueryResult & { errorCode?: string }).errorCode;
        if (result.outcome === "UNKNOWN" && errorCode) {
          errorCodeCounts[errorCode] = (errorCodeCounts[errorCode] ?? 0) + 1;
        }
      }

      const expectation = EXPECTATIONS[PROFILE][scenario];
      const measuredDependencyCalls = dependencyCalls;
      assert.equal(
        outcomeCounts[expectation.outcome],
        ITERATIONS,
        `${PROFILE}/${scenario} returned unexpected outcomes: ${JSON.stringify(outcomeCounts)}; dependencyCalls=${measuredDependencyCalls}`,
      );
      assert.equal(
        measuredDependencyCalls,
        expectation.dependencyCalls?.(ITERATIONS) ??
          ITERATIONS * (expectation.attemptsPerOperation ?? 1),
        `${PROFILE}/${scenario} used an unexpected number of dependency calls`,
      );
      const breaker = breakerOf(gateway);
      const breakerMetrics = breaker?.getMetrics() ?? {
        state: "NOT_INSTALLED",
        failedCalls: 0,
        rejectedCalls: 0,
      };
      if (PROFILE === "G2" && scenario.startsWith("sustained-")) {
        assert(breaker, "G2 requires a circuit breaker probe");
        assert.equal(breakerMetrics.state, CircuitState.OPEN);
        assert.equal(breakerMetrics.failedCalls, 3);
        assert.equal(breakerMetrics.rejectedCalls, ITERATIONS - 3);
      }

      let recovery: Record<string, unknown> | undefined;
      if (PROFILE === "G2" && scenario === "sustained-503") {
        scenario = "success";
        await new Promise((resolve) => setTimeout(resolve, 100));
        const callsBeforeRecovery = dependencyCalls;
        const recovered = await gateway.queryPayment({
          txnRef: "RECOVERY0001",
          amount: 150_000,
          createdAt: new Date("2026-12-05T12:00:00+07:00"),
        });
        assert.equal(recovered.outcome, "SUCCESS");
        assert.equal(dependencyCalls - callsBeforeRecovery, 1);
        assert.equal(breaker?.getState(), CircuitState.CLOSED);
        recovery = {
          outcome: recovered.outcome,
          dependencyCalls: dependencyCalls - callsBeforeRecovery,
          breakerState: breaker?.getState(),
        };
      }

      results.push({
        scenario: nextScenario,
        operations: ITERATIONS,
        outcomeCounts,
        errorCodeCounts,
        dependencyCalls: measuredDependencyCalls,
        attemptsPerOperation: measuredDependencyCalls / ITERATIONS,
        breaker: {
          state: breakerMetrics.state,
          failedCalls: breakerMetrics.failedCalls,
          rejectedCalls: breakerMetrics.rejectedCalls,
        },
        ...(recovery ? { recovery } : {}),
        p50Ms: Number(percentile(latencies, 0.5).toFixed(2)),
        p95Ms: Number(percentile(latencies, 0.95).toFixed(2)),
        p99Ms: Number(percentile(latencies, 0.99).toFixed(2)),
      });
    }
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }

  const report = {
    version: PROFILE,
    metadata: {
      recordedAt: new Date().toISOString(),
      commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
      node: process.version,
      platform: `${platform()}-${arch()}`,
      iterationsPerScenario: ITERATIONS,
      warmupIterations: WARMUP_ITERATIONS,
      slowResponseMs: SLOW_RESPONSE_MS,
    },
    results,
  };
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  const outputPath = process.env.PAYMENT_BENCHMARK_OUTPUT;
  if (outputPath) await writeFile(outputPath, serialized, "utf8");
  console.log(serialized);
  console.log(`Payment resilience ${PROFILE} tests passed`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
