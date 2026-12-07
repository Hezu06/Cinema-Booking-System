/**
 * Regression test for the SePay circuit breaker and retry budget.
 *
 * Background — a breaker that could never open
 * -------------------------------------------
 * `SepayGateway.queryPayment()` and `createVirtualAccount()` report failures as *return
 * values* (`{ outcome: "UNKNOWN" }`, `{ ok: false }`), while `CircuitBreaker` counts
 * failures only by catching a throw (`onFailure` lives in the `catch` branch of
 * `execute`). Recording a returned failure was therefore scored as a *success*:
 *
 *   16 consecutive 503s from the provider
 *   -> breaker CLOSED, failedCalls=0, successfulCalls=16
 *
 * VNPAY did not have this bug because `VnpayDependencyError` is thrown into the breaker.
 * The practical consequence was that SePay's breaker never opened, so the reconciliation
 * worker kept hammering a dead provider — the exact failure mode the breaker exists to
 * prevent, on the provider that is live in production.
 *
 * What this test locks down
 * -------------------------
 *  1. Sustained 5xx opens the breaker, and it then fast-fails without calling the provider.
 *  2. The breaker recovers to CLOSED after a successful probe.
 *  3. A 401 (our own misconfiguration) does NOT trip the breaker.
 *  4. Transient 5xx is retried up to the configured budget; 401 is not retried.
 *  5. A genuine answer ("order not listed", "awaiting transfer") does NOT trip the breaker.
 *  6. Breaker-disabled mode still passes results through unchanged.
 *  7. Webhook HMAC verification: valid signature accepted, tampered body/stale timestamp/
 *     missing secret rejected.
 *
 * Cases 5 and 7 are there to stop the fix from overshooting: counting normal business
 * answers or breaking signature checks would be worse than the bug being fixed.
 *
 * Run: npm run test:sepay-resilience
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { SepayGateway } from "../src/data-access/gateways/sepay.gateway.js";
import {
  CircuitState,
  type CircuitBreakerMetrics,
} from "../src/data-access/resilience/circuit-breaker.js";

// ---------------------------------------------------------------------------
// Mock SePay server
// ---------------------------------------------------------------------------

type Mode = "ok" | "500" | "503" | "429" | "401" | "ok-after-2" | "not-listed" | "pending";

interface MockState {
  mode: Mode;
  calls: number;
  /** Statuses returned before switching to success in `ok-after-2`. */
  failFirst: number;
}

const state: MockState = { mode: "ok", calls: 0, failFirst: 2 };

/** Renders the JSON body SePay v2 returns for the given mode. */
function payloadFor(mode: Mode, path: string): { status: number; body: unknown } {
  if (mode === "500") return { status: 500, body: { error: "internal" } };
  if (mode === "503") return { status: 503, body: { error: "unavailable" } };
  if (mode === "429") return { status: 429, body: { error: "rate limited" } };
  if (mode === "401") return { status: 401, body: { error: "unauthorized" } };

  if (path.includes("/orders?")) {
    if (mode === "not-listed") return { status: 200, body: { data: [] } };
    if (mode === "pending") {
      return {
        status: 200,
        body: { data: [{ order_code: "PAY1", status: "Pending", paid_amount: 0 }] },
      };
    }
    return {
      status: 200,
      body: { data: [{ order_code: "PAY1", status: "Paid", paid_amount: 100_000 }] },
    };
  }

  // Account creation.
  return {
    status: 200,
    body: {
      data: {
        id: "order-uuid",
        order_code: "CBS1",
        va_number: "1234567890",
        va_holder_name: "CINEMA",
        bank_name: "Vietcombank",
        amount: 100_000,
        expired_at: "2026-12-08T00:00:00Z",
      },
    },
  };
}

function startMockServer(): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer((request, response) => {
    state.calls += 1;
    const path = request.url ?? "";
    const effective: Mode =
      state.mode === "ok-after-2" && state.calls > state.failFirst ? "ok" : state.mode;

    const { status, body } = payloadFor(
      effective === "ok-after-2" ? "503" : effective,
      path,
    );
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(body));
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}/v2` });
    });
  });
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

const checks: Array<{ label: string; ok: boolean; detail: string }> = [];
function check(label: string, ok: boolean, detail: string): void {
  checks.push({ label, ok, detail });
  console.log(`  ${ok ? "✓" : "✗"} ${label.padEnd(58)} ${detail}`);
}

function metrics(gateway: SepayGateway): CircuitBreakerMetrics {
  return gateway.breaker.getMetrics();
}

/** Gateway tuned so the breaker opens quickly and recovery is observable within a test. */
function makeGateway(baseUrl: string, overrides: Partial<Parameters<typeof buildConfig>[0]> = {}) {
  return new SepayGateway(buildConfig(baseUrl, overrides));
}

interface GatewayConfig {
  maxAttempts: number;
  breakerEnabled: boolean;
  volumeThreshold: number;
  resetTimeoutMs: number;
}
function buildConfig(baseUrl: string, overrides: Partial<GatewayConfig> = {}) {
  return {
    accessKey: "test-access-key",
    webhookSecret: "test-webhook-secret",
    bankAccountId: "test-bank-account",
    apiBaseUrl: baseUrl,
    timeoutMs: 1_000,
    queryMaxAttempts: overrides.maxAttempts ?? 1,
    queryRetryBaseMs: 1,
    queryRetryMaxMs: 2,
    queryTotalDeadlineMs: 3_000,
    breakerEnabled: overrides.breakerEnabled ?? true,
    breakerTimeoutMs: 1_000,
    breakerErrorThresholdPercentage: 50,
    breakerResetTimeoutMs: overrides.resetTimeoutMs ?? 60,
    breakerVolumeThreshold: overrides.volumeThreshold ?? 3,
    breakerRollingWindowMs: 10_000,
  };
}

const lookup = (gateway: SepayGateway) =>
  gateway.queryPayment({ txnRef: "PAY1", amount: 100_000, createdAt: new Date() });

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const { server, baseUrl } = await startMockServer();
  console.log("==================================================================");
  console.log("🔌 SEPAY GATEWAY — circuit breaker, retry budget, webhook signature");
  console.log("==================================================================");

  try {
    // ---- 1: sustained 5xx opens the breaker ------------------------------
    console.log("\n[1/7] 503 liên tục phải mở breaker (đây chính là lỗi đã sửa)");
    state.mode = "503";
    state.calls = 0;
    let gateway = makeGateway(baseUrl);

    for (let i = 0; i < 4; i += 1) {
      const result = await lookup(gateway);
      assert.equal(result.outcome, "UNKNOWN", "a 503 must never be reported as paid");
    }
    const opened = metrics(gateway);
    check(
      "provider 5xx được tính là lỗi của breaker",
      opened.failedCalls >= 3,
      `failedCalls=${opened.failedCalls} successfulCalls=${opened.successfulCalls}`,
    );
    check(
      "breaker chuyển OPEN",
      opened.state === CircuitState.OPEN,
      `state=${opened.state}`,
    );

    // Once OPEN, no further request may reach the provider.
    const callsBefore = state.calls;
    const blocked = await lookup(gateway);
    check(
      "khi OPEN thì fast-fail, không gọi provider",
      state.calls === callsBefore && blocked.outcome === "UNKNOWN",
      `${state.calls - callsBefore} lần gọi provider · code=${blocked.errorCode}`,
    );
    check(
      "lỗi khi mạch mở vẫn giữ ghế (UNKNOWN + retryable)",
      blocked.retryable === true,
      `retryable=${String(blocked.retryable)}`,
    );

    // ---- 2: recovery ------------------------------------------------------
    console.log("\n[2/7] Breaker phục hồi sau khi provider khoẻ lại");
    state.mode = "ok";
    await sleep(120); // > breakerResetTimeoutMs
    const recovered = await lookup(gateway);
    check(
      "probe thành công đóng mạch lại",
      recovered.outcome === "SUCCESS" && gateway.breaker.getState() === CircuitState.CLOSED,
      `outcome=${recovered.outcome} state=${gateway.breaker.getState()}`,
    );

    // ---- 3: 401 must not trip the breaker --------------------------------
    console.log("\n[3/7] 401 là lỗi cấu hình của ta — KHÔNG được mở breaker");
    state.mode = "401";
    state.calls = 0;
    gateway = makeGateway(baseUrl);
    for (let i = 0; i < 5; i += 1) await lookup(gateway);
    const after401 = metrics(gateway);
    check(
      "401 không được tính là lỗi provider",
      after401.failedCalls === 0,
      `failedCalls=${after401.failedCalls}`,
    );
    check(
      "breaker vẫn CLOSED sau 5 lần 401",
      after401.state === CircuitState.CLOSED,
      `state=${after401.state}`,
    );

    // ---- 4: retry budget --------------------------------------------------
    console.log("\n[4/7] Retry: 5xx đáng thử lại, 401 thì không");
    state.mode = "503";
    state.calls = 0;
    gateway = makeGateway(baseUrl, { maxAttempts: 3, breakerEnabled: false });
    await lookup(gateway);
    check(
      "503 với maxAttempts=3 gọi provider đúng 3 lần",
      state.calls === 3,
      `${state.calls} lần gọi`,
    );

    state.mode = "401";
    state.calls = 0;
    gateway = makeGateway(baseUrl, { maxAttempts: 3, breakerEnabled: false });
    await lookup(gateway);
    check(
      "401 với maxAttempts=3 chỉ gọi 1 lần",
      state.calls === 1,
      `${state.calls} lần gọi`,
    );

    state.mode = "ok-after-2";
    state.calls = 0;
    gateway = makeGateway(baseUrl, { maxAttempts: 3, breakerEnabled: false });
    const eventual = await lookup(gateway);
    check(
      "thử lại thành công sau 2 lần lỗi",
      eventual.outcome === "SUCCESS" && state.calls === 3,
      `outcome=${eventual.outcome} sau ${state.calls} lần gọi`,
    );

    // ---- 5: real answers must not trip the breaker -----------------------
    console.log("\n[5/7] Câu trả lời thật (không phải sự cố) KHÔNG được mở breaker");
    state.mode = "not-listed";
    state.calls = 0;
    gateway = makeGateway(baseUrl, { volumeThreshold: 3 });
    for (let i = 0; i < 5; i += 1) await lookup(gateway);
    check(
      "SEPAY_ORDER_NOT_LISTED không mở breaker",
      gateway.breaker.getState() === CircuitState.CLOSED && metrics(gateway).failedCalls === 0,
      `state=${gateway.breaker.getState()} failedCalls=${metrics(gateway).failedCalls}`,
    );

    state.mode = "pending";
    gateway = makeGateway(baseUrl, { volumeThreshold: 3 });
    for (let i = 0; i < 5; i += 1) await lookup(gateway);
    const pendingResult = await lookup(gateway);
    check(
      "đơn đang chờ chuyển khoản không mở breaker",
      gateway.breaker.getState() === CircuitState.CLOSED &&
        pendingResult.errorCode === "SEPAY_ORDER_PENDING",
      `state=${gateway.breaker.getState()} code=${pendingResult.errorCode}`,
    );

    // ---- 6: breaker disabled passes through ------------------------------
    console.log("\n[6/7] Breaker tắt (SEPAY_BREAKER_ENABLED=0) phải pass-through");
    state.mode = "503";
    state.calls = 0;
    gateway = makeGateway(baseUrl, { breakerEnabled: false });
    for (let i = 0; i < 5; i += 1) await lookup(gateway);
    check(
      "tắt breaker thì không chặn request nào",
      state.calls === 5 && metrics(gateway).state === CircuitState.CLOSED,
      `${state.calls} lần gọi provider`,
    );

    // ---- 7: account creation also counts as failure ----------------------
    console.log("\n[7/7] createVirtualAccount cũng phải báo lỗi cho breaker");
    state.mode = "503";
    state.calls = 0;
    gateway = makeGateway(baseUrl, { volumeThreshold: 3 });
    for (let i = 0; i < 4; i += 1) {
      const created = await gateway.createVirtualAccount({ orderCode: "CBS1", amount: 100_000 });
      assert.equal(created.ok, false);
    }
    const afterCreate = metrics(gateway);
    check(
      "tạo VA thất bại được tính là lỗi provider",
      afterCreate.failedCalls >= 3 && afterCreate.state === CircuitState.OPEN,
      `failedCalls=${afterCreate.failedCalls} state=${afterCreate.state}`,
    );

    // ---- 8: webhook signature -------------------------------------------
    console.log("\n[8/8] Xác thực chữ ký webhook HMAC-SHA256");
    const secret = "test-webhook-secret";
    const rawBody = Buffer.from(
      JSON.stringify({ transferType: "in", code: "CBS1", transferAmount: 100_000 }),
      "utf8",
    );
    const nowSeconds = Math.floor(Date.now() / 1000);
    const sign = (timestamp: number, body: string) =>
      "sha256=" + createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");

    const signer = makeGateway(baseUrl);
    const validSignature = sign(nowSeconds, rawBody.toString("utf8"));

    check(
      "chữ ký hợp lệ được chấp nhận",
      signer.verifyWebhookSignature({
        rawBody,
        signature: validSignature,
        timestamp: String(nowSeconds),
      }),
      "signature đúng",
    );
    check(
      "body bị sửa thì bị từ chối",
      !signer.verifyWebhookSignature({
        rawBody: Buffer.from(JSON.stringify({ transferType: "in", code: "CBS1", transferAmount: 1 })),
        signature: validSignature,
        timestamp: String(nowSeconds),
      }),
      "HMAC lệch",
    );
    check(
      "timestamp cũ (replay) bị từ chối",
      !signer.verifyWebhookSignature({
        rawBody,
        signature: sign(nowSeconds - 3600, rawBody.toString("utf8")),
        timestamp: String(nowSeconds - 3600),
      }),
      "quá 300 giây",
    );
    check(
      "thiếu chữ ký hoặc timestamp bị từ chối",
      !signer.verifyWebhookSignature({ rawBody, signature: undefined, timestamp: String(nowSeconds) }) &&
        !signer.verifyWebhookSignature({ rawBody, signature: validSignature, timestamp: undefined }),
      "thiếu tham số",
    );
    check(
      "chữ ký sai định dạng không làm crash",
      !signer.verifyWebhookSignature({
        rawBody,
        signature: "sha256=deadbeef",
        timestamp: String(nowSeconds),
      }),
      "độ dài lệch",
    );

    const noSecret = new SepayGateway({
      ...buildConfig(baseUrl),
      webhookSecret: "",
    });
    check(
      "không có webhook secret thì từ chối tất cả",
      !noSecret.verifyWebhookSignature({
        rawBody,
        signature: validSignature,
        timestamp: String(nowSeconds),
      }),
      "secret rỗng",
    );

    // ---- parseTransfer ---------------------------------------------------
    console.log("\n[9/9] parseTransfer chỉ nhận tiền vào");
    check(
      "transferType=in được nhận, amount đúng",
      signer.parseTransfer({ transferType: "in", code: "CBS1", transferAmount: 100_000 })?.amount ===
        100_000,
      "in",
    );
    check(
      "transferType=out bị bỏ qua",
      signer.parseTransfer({ transferType: "out", code: "CBS1", transferAmount: 100_000 }) === null,
      "out -> null",
    );
    check(
      "thiếu code bị bỏ qua",
      signer.parseTransfer({ transferType: "in", transferAmount: 100_000 }) === null,
      "thiếu code -> null",
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  const failed = checks.filter((item) => !item.ok);
  console.log("\n==================================================================");
  console.log(`🏁 KẾT QUẢ: ${checks.length - failed.length}/${checks.length} kiểm tra đạt`);
  if (failed.length > 0) {
    for (const item of failed) console.log(`   ✗ ${item.label} — ${item.detail}`);
    console.log("==================================================================");
    throw new Error(`${failed.length} kiểm tra thất bại`);
  }
  console.log("==================================================================");
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error("\n❌ Test thất bại:", error instanceof Error ? error.message : error);
    process.exit(1);
  });
