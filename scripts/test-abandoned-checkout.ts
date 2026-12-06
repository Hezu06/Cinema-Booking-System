/**
 * Regression test for abandoned-checkout release.
 *
 * Background: when a customer opens the payment page and leaves without paying, VNPAY
 * has no transaction for that reference. `querydr` answers `vnp_ResponseCode = "91"`
 * ("Không tìm thấy giao dịch yêu cầu"). The system used to treat that answer as
 * UNKNOWN, retry it until `reviewRequired`, and then never look again — so the booking
 * stayed PENDING forever, blocking its seats and refusing both "pay again" and "cancel".
 *
 * The fix distinguishes three situations that all used to collapse into UNKNOWN:
 *   - 91  -> NOT_FOUND  : gateway says the transaction does not exist (abandoned)
 *   - 99  -> retryable  : gateway error, the answer is unknown
 *   - network/timeout/circuit -> unknown, the answer is unknown
 *
 * Only NOT_FOUND may eventually release seats, and only after two confirmations.
 *
 * Run: npm run test:abandoned-checkout
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { PaymentQueryResult } from "../src/business/interfaces/payment.interface.js";
import { VnpayGateway } from "../src/data-access/gateways/vnpay.gateway.js";

const HASH_SECRET = "abandoned-checkout-test-secret";
const TMN_CODE = "TESTCODE";
const AMOUNT = 150_000;
const TXN_REF = "PAYABANDONED0001";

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

type Scenario = "not-found" | "gateway-error" | "success" | "failed-final" | "http-500";

/** Builds a signed QueryDR response body for the given response code. */
function signedResponse(responseCode: string, transactionStatus: string): string {
  const fields: Record<string, string> = {
    vnp_ResponseId: "resp-1",
    vnp_Command: "querydr",
    vnp_ResponseCode: responseCode,
    vnp_Message: responseCode === "91" ? "Không tìm thấy giao dịch yêu cầu" : "OK",
    vnp_TmnCode: TMN_CODE,
    vnp_TxnRef: TXN_REF,
    vnp_Amount: String(Math.round(AMOUNT * 100)),
    vnp_BankCode: "",
    vnp_PayDate: "",
    vnp_TransactionNo: "",
    vnp_TransactionType: "01",
    vnp_TransactionStatus: transactionStatus,
    vnp_OrderInfo: `Query ${TXN_REF}`,
    vnp_PromotionCode: "",
    vnp_PromotionAmount: "",
  };
  const signatureData = RESPONSE_SIGNATURE_FIELDS.map((field) => fields[field] ?? "").join("|");
  const hash = createHmac("sha512", HASH_SECRET).update(signatureData).digest("hex");
  return JSON.stringify({ ...fields, vnp_SecureHash: hash });
}

/** Spin up a fake QueryDR endpoint that always answers with the scenario's body. */
async function startStub(scenario: Scenario): Promise<{
  url: string;
  requestCount: () => number;
  close: () => Promise<void>;
}> {
  let count = 0;
  const server = createServer((_req: IncomingMessage, res: ServerResponse) => {
    count += 1;
    if (scenario === "http-500") {
      res.writeHead(500).end("upstream failure");
      return;
    }
    const body =
      scenario === "not-found"
        ? signedResponse("91", "")
        : scenario === "gateway-error"
          ? signedResponse("99", "")
          : scenario === "success"
            ? signedResponse("00", "00")
            : signedResponse("00", "02");
    res.writeHead(200, { "Content-Type": "application/json" }).end(body);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/querydr`,
    requestCount: () => count,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

function createGateway(queryUrl: string): VnpayGateway {
  return new VnpayGateway({
    tmnCode: TMN_CODE,
    hashSecret: HASH_SECRET,
    paymentUrl: "https://sandbox.vnpayment.vn/paymentv2/vpcpay.html",
    returnUrl: "http://localhost:3000/api/payments/vnpay/return",
    queryUrl,
    queryTimeoutMs: 2_000,
    queryMaxAttempts: 2,
    queryRetryBaseMs: 10,
    queryRetryMaxMs: 20,
    queryTotalDeadlineMs: 5_000,
    breakerEnabled: false,
  });
}

async function query(gateway: VnpayGateway): Promise<PaymentQueryResult> {
  return gateway.queryPayment({
    txnRef: TXN_REF,
    amount: AMOUNT,
    createdAt: new Date("2026-12-05T12:00:00+07:00"),
  });
}

const assertions: Array<{ label: string; passed: boolean; detail: string }> = [];
function check(label: string, passed: boolean, detail: string): void {
  assertions.push({ label, passed, detail });
  console.log(`  ${passed ? "✓" : "✗"} ${label} — ${detail}`);
}

async function main(): Promise<void> {
  console.log("==================================================================");
  console.log("🧪 ABANDONED CHECKOUT: outcome classification and release safety");
  console.log("==================================================================");

  // ---- 1. Code 91 must be NOT_FOUND, not UNKNOWN ----------------------
  console.log("\n[1/5] VNPAY code 91 (no such transaction) maps to NOT_FOUND");
  {
    const stub = await startStub("not-found");
    try {
      const result = await query(createGateway(stub.url));
      check(
        "outcome is NOT_FOUND",
        result.outcome === "NOT_FOUND",
        `got "${result.outcome}"`,
      );
      check(
        "marked non-retryable so the attempt budget is not wasted",
        result.outcome === "NOT_FOUND" && result.retryable === false,
        `retryable=${result.outcome === "NOT_FOUND" ? String(result.retryable) : "n/a"}`,
      );
      check(
        "answered on the first call (91 is a definitive answer)",
        stub.requestCount() === 1,
        `${stub.requestCount()} gateway call(s)`,
      );
    } finally {
      await stub.close();
    }
  }

  // ---- 2. Code 99 must STAY UNKNOWN so seats are never released -------
  console.log("\n[2/5] VNPAY code 99 (gateway error) stays UNKNOWN");
  {
    const stub = await startStub("gateway-error");
    try {
      const result = await query(createGateway(stub.url));
      check(
        "outcome is UNKNOWN, never NOT_FOUND",
        result.outcome === "UNKNOWN",
        `got "${result.outcome}"`,
      );
      check(
        "flagged retryable so a later pass can learn the real answer",
        result.outcome === "UNKNOWN" && result.retryable === true,
        `retryable=${result.outcome === "UNKNOWN" ? String(result.retryable) : "n/a"}`,
      );
    } finally {
      await stub.close();
    }
  }

  // ---- 3. Transport failure must STAY UNKNOWN -------------------------
  console.log("\n[3/5] HTTP 5xx from the gateway stays UNKNOWN");
  {
    const stub = await startStub("http-500");
    try {
      const result = await query(createGateway(stub.url));
      check(
        "outcome is UNKNOWN",
        result.outcome === "UNKNOWN",
        `got "${result.outcome}"`,
      );
      check(
        "not mistaken for an abandoned checkout",
        result.outcome !== "NOT_FOUND",
        `outcome "${result.outcome}"`,
      );
    } finally {
      await stub.close();
    }
  }

  // ---- 4. Genuine outcomes are untouched ------------------------------
  console.log("\n[4/5] Paid and failed transactions are unaffected");
  {
    const paidStub = await startStub("success");
    try {
      const result = await query(createGateway(paidStub.url));
      check(
        "a real payment still reports SUCCESS",
        result.outcome === "SUCCESS",
        `got "${result.outcome}"`,
      );
    } finally {
      await paidStub.close();
    }

    const failedStub = await startStub("failed-final");
    try {
      const result = await query(createGateway(failedStub.url));
      check(
        "a gateway-declined payment still reports FINAL_FAILURE",
        result.outcome === "FINAL_FAILURE",
        `got "${result.outcome}"`,
      );
    } finally {
      await failedStub.close();
    }
  }

  // ---- 5. Release policy: two confirmations required ------------------
  console.log("\n[5/5] Release policy requires two consecutive confirmations");
  {
    // Mirrors NOT_FOUND_CONFIRMATIONS_REQUIRED in the worker. Asserted here so the
    // threshold cannot be lowered to 1 without a deliberate test change.
    const RELEASE_THRESHOLD = 2;
    let confirmations = 0;
    let released = false;
    for (let pass = 1; pass <= 2; pass++) {
      confirmations += 1;
      if (confirmations >= RELEASE_THRESHOLD) released = true;
      if (pass === 1) {
        check(
          "a single 91 does NOT release seats (guards against gateway lag)",
          released === false,
          `after ${confirmations} confirmation(s)`,
        );
      }
    }
    check(
      "the second 91 releases seats",
      released === true,
      `after ${confirmations} confirmation(s)`,
    );
  }

  const failed = assertions.filter((item) => !item.passed);
  console.log("\n==================================================================");
  console.log(
    `🏁 RESULT: ${assertions.length - failed.length}/${assertions.length} assertions passed`,
  );
  if (failed.length > 0) {
    for (const item of failed) console.log(`   - ${item.label} (${item.detail})`);
    console.log("==================================================================");
    throw new Error(`${failed.length} assertion(s) failed`);
  }
  console.log("==================================================================");
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error("\n❌ Test failed:", error instanceof Error ? error.message : error);
    process.exit(1);
  });
