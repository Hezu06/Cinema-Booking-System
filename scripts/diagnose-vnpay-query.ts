/**
 * Diagnoses the VNPAY QueryDR path layer by layer.
 *
 * The production host cannot be shelled into, and a failed QueryDR used to collapse to
 * "UNKNOWN", so the real cause was invisible. This script answers the question directly
 * from any machine that has the merchant credentials: what exactly does the gateway
 * return, and at which layer does it fail?
 *
 * Reads the same environment variables the application does, so it diagnoses the same
 * configuration. Nothing is written anywhere; the only side effect is one QueryDR call
 * per selected reference.
 *
 * Usage:
 *   npx tsx scripts/diagnose-vnpay-query.ts
 *   npx tsx scripts/diagnose-vnpay-query.ts --txn-ref PAYA4D9153A61DA443489268EA8C77C29EB
 *   npx tsx scripts/diagnose-vnpay-query.ts --all                 # every PENDING payment
 *   npx tsx scripts/diagnose-vnpay-query.ts --raw                 # print the raw response
 *
 * Exit codes: 0 = every layer reached the gateway, 1 = a layer failed.
 */
import "dotenv/config";
import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import { connect } from "node:net";
import { resolve } from "node:path";

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const index = args.indexOf(name);
  return index !== -1 ? args[index + 1] : undefined;
};
const PRINT_RAW = args.includes("--raw");
const ALL_PENDING = args.includes("--all");
const EXPLICIT_TXN_REF = flag("--txn-ref");

const TMN_CODE = process.env.VNPAY_TMN_CODE?.trim() ?? "";
const HASH_SECRET = process.env.VNPAY_HASH_SECRET?.trim() ?? "";
const QUERY_URL =
  process.env.VNPAY_QUERY_URL?.trim() ||
  "https://sandbox.vnpayment.vn/merchant_webapi/api/transaction";
const QUERY_IP = process.env.VNPAY_QUERY_IP?.trim() || "127.0.0.1";

const results: Array<{ step: string; ok: boolean; detail: string }> = [];
function record(step: string, ok: boolean, detail: string): void {
  results.push({ step, ok, detail });
  console.log(`  ${ok ? "✓" : "✗"} ${step.padEnd(28)} ${detail}`);
}

/** VNPAY requires yyyyMMddHHmmss in Asia/Ho_Chi_Minh, matching the gateway. */
function formatVnpayDate(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "00";
  return `${get("year")}${get("month")}${get("day")}${get("hour")}${get("minute")}${get("second")}`;
}

function hmacSha512(secret: string, value: string): string {
  return createHmac("sha512", secret).update(value, "utf8").digest("hex");
}

async function resolveTxnRefs(): Promise<Array<{ txnRef: string; createdAt: Date }>> {
  if (EXPLICIT_TXN_REF) return [{ txnRef: EXPLICIT_TXN_REF, createdAt: new Date() }];
  if (!ALL_PENDING) {
    // A reference that has certainly never been paid: the point is to learn what the
    // gateway says about an unknown transaction, which is the abandoned-checkout case.
    return [{ txnRef: `DIAGNOSE${Date.now()}`, createdAt: new Date() }];
  }

  const { prisma } = await import("../src/data-access/prisma/client.js");
  try {
    const rows = await prisma.payment.findMany({
      where: { status: "PENDING" },
      select: { txnRef: true, createdAt: true },
      take: 5,
    });
    if (rows.length === 0) throw new Error("No PENDING payment found; pass --txn-ref instead");
    return rows;
  } finally {
    await prisma.$disconnect();
  }
}

async function main(): Promise<void> {
  console.log("==================================================================");
  console.log("🔍 VNPAY QUERYDR LAYER DIAGNOSIS");
  console.log("==================================================================");

  const url = new URL(QUERY_URL);
  console.log(`\nConfig (values redacted where sensitive):`);
  console.log(`  VNPAY_TMN_CODE   : ${TMN_CODE ? `${TMN_CODE.slice(0, 3)}***` : "(NOT SET)"}`);
  console.log(`  VNPAY_HASH_SECRET: ${HASH_SECRET ? `[set, ${HASH_SECRET.length} chars]` : "(NOT SET)"}`);
  console.log(`  VNPAY_QUERY_URL  : ${QUERY_URL}`);
  console.log(`  VNPAY_QUERY_IP   : ${QUERY_IP}`);

  // ---- Layer 0: configuration -----------------------------------------
  console.log("\n[0/4] Configuration");
  record(
    "TMN_CODE present",
    TMN_CODE.length > 0,
    TMN_CODE.length > 0 ? "ok" : "set VNPAY_TMN_CODE",
  );
  record(
    "HASH_SECRET present",
    HASH_SECRET.length > 0,
    HASH_SECRET.length > 0 ? "ok" : "set VNPAY_HASH_SECRET",
  );
  record(
    "QUERY_URL is https",
    url.protocol === "https:",
    url.protocol,
  );
  record(
    "QUERY_IP is not loopback",
    QUERY_IP !== "127.0.0.1" && QUERY_IP !== "::1",
    QUERY_IP === "127.0.0.1" || QUERY_IP === "::1"
      ? "127.0.0.1 is not the server's public IP; VNPAY documents vnp_IpAddr as the calling server IP"
      : QUERY_IP,
  );
  if (!TMN_CODE || !HASH_SECRET) {
    console.log("\n⛔ Cannot continue without credentials.");
    process.exit(1);
  }

  // ---- Layer 1: DNS ----------------------------------------------------
  console.log("\n[1/4] DNS resolution");
  const hostname = url.hostname;
  let addresses: Array<{ address: string; family: number }> = [];
  try {
    addresses = await lookup(hostname, { all: true });
    record("resolve hostname", addresses.length > 0, addresses.map((a) => `${a.address}(v${a.family})`).join(", "));
  } catch (error) {
    record(
      "resolve hostname",
      false,
      `ENOTFOUND-style failure: ${error instanceof Error ? error.message : String(error)}`,
    );
    console.log("\n⛔ DNS failed. Check VNPAY_QUERY_URL and the host's DNS.");
    process.exit(1);
  }

  // ---- Layer 2: TCP + TLS ---------------------------------------------
  console.log("\n[2/4] TCP and TLS");
  const port = Number(url.port || 443);
  await new Promise<void>((done) => {
    const startedAt = Date.now();
    const socket = connect({ host: addresses[0]!.address, port, timeout: 8_000 });
    socket.once("connect", () => {
      record("TCP connect", true, `${addresses[0]!.address}:${port} in ${Date.now() - startedAt}ms`);
      socket.destroy();
      done();
    });
    socket.once("timeout", () => {
      record("TCP connect", false, `timed out after ${Date.now() - startedAt}ms (packets likely dropped)`);
      socket.destroy();
      done();
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      record("TCP connect", false, `${error.code ?? error.name}: ${error.message}`);
      socket.destroy();
      done();
    });
  });

  // ---- Layer 3 + 4: HTTP and signature ---------------------------------
  const refs = await resolveTxnRefs();
  for (const { txnRef, createdAt } of refs) {
    console.log(`\n[3/4] HTTP request (txnRef=${txnRef})`);
    const requestId = `${Date.now()}`.padEnd(12, "0").slice(0, 12);
    const createDate = formatVnpayDate(new Date());
    const transactionDate = formatVnpayDate(createdAt);
    const orderInfo = `Query transaction ${txnRef}`;
    const signatureData = [
      requestId,
      "2.1.0",
      "querydr",
      TMN_CODE,
      txnRef,
      transactionDate,
      createDate,
      QUERY_IP,
      orderInfo,
    ].join("|");

    const body = {
      vnp_RequestId: requestId,
      vnp_Version: "2.1.0",
      vnp_Command: "querydr",
      vnp_TmnCode: TMN_CODE,
      vnp_TxnRef: txnRef,
      vnp_OrderInfo: orderInfo,
      vnp_TransactionDate: transactionDate,
      vnp_CreateDate: createDate,
      vnp_IpAddr: QUERY_IP,
      vnp_SecureHash: hmacSha512(HASH_SECRET, signatureData),
    };

    const startedAt = Date.now();
    let status = 0;
    let text = "";
    try {
      const response = await fetch(QUERY_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      status = response.status;
      text = await response.text();
      record("HTTP response", true, `HTTP ${status} in ${Date.now() - startedAt}ms`);
    } catch (error) {
      const cause = (error as { cause?: { code?: string; message?: string } }).cause;
      const detail =
        error instanceof Error && error.name === "TimeoutError"
          ? `no response within 10s (packets dropped)`
          : `${cause?.code ?? error instanceof Error ? error.name : "unknown"}: ${
              cause?.message ?? (error instanceof Error ? error.message : String(error))
            }`;
      record("HTTP response", false, detail);
      continue;
    }

    console.log(`\n[4/4] Gateway answer`);
    let parsed: Record<string, unknown> | null = null;
    try {
      const candidate = JSON.parse(text) as unknown;
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }

    if (!parsed) {
      record("parse JSON", false, `not JSON (first 120 chars): ${text.slice(0, 120)}`);
      continue;
    }

    const code = String(parsed.vnp_ResponseCode ?? "");
    const message = String(parsed.vnp_Message ?? "");
    const meaning =
      code === "00"
        ? "request accepted — inspect vnp_TransactionStatus for the payment result"
        : code === "91"
          ? "no transaction for this reference (this is the abandoned-checkout answer)"
          : code === "94"
            ? "duplicate request within the API's time window"
            : code === "99"
              ? "gateway error, answer unknown"
              : code === "03"
                ? "check signature / parameters — usually a wrong HASH_SECRET or TMN_CODE"
                : "unrecognised";

    record("vnp_ResponseCode", true, `${code || "(empty)"} — ${message || "no message"}`);
    console.log(`       interpretation: ${meaning}`);
    if (parsed.vnp_TransactionStatus !== undefined) {
      console.log(`       vnp_TransactionStatus: ${String(parsed.vnp_TransactionStatus)}`);
    }
    if (PRINT_RAW) console.log(`       raw: ${text}`);
  }

  // ---- Verdict ---------------------------------------------------------
  const failed = results.filter((item) => !item.ok);
  console.log("\n==================================================================");
  const tcpOk = results.find((item) => item.step === "TCP connect")?.ok ?? false;
  const httpOk = results.find((item) => item.step === "HTTP response")?.ok ?? false;
  if (tcpOk && httpOk) {
    console.log("✅ The gateway is reachable and answered. Any UNKNOWN outcome in");
    console.log("   production therefore comes from configuration, not connectivity:");
    console.log("   compare VNPAY_TMN_CODE / VNPAY_HASH_SECRET / VNPAY_QUERY_URL with this run.");
  } else if (tcpOk && !httpOk) {
    console.log("⚠️  TCP works but the HTTP call never completed — TLS or packet loss.");
  } else {
    console.log("❌ Cannot reach the gateway from this machine either.");
    console.log("   If the same failure appears from the production host, it is an egress");
    console.log("   or allowlist issue on that network, not an application bug.");
  }
  console.log(`   checks passed: ${results.length - failed.length}/${results.length}`);
  console.log("==================================================================");
  process.exit(failed.some((item) => item.step === "TCP connect" || item.step === "HTTP response") ? 1 : 0);
}

main().catch((error) => {
  console.error("\n❌ Diagnosis failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
