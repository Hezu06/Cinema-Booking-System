/**
 * SePay gateway — virtual-account (VA) payments.
 *
 * How this differs from VNPAY, and why it is modelled separately:
 *
 *  - VNPAY redirects the customer to a hosted card page and reports the result back in
 *    a query string. SePay VA instead reserves a *bank account number* per order: the
 *    customer transfers money to it, and SePay notifies us out of band.
 *  - There is therefore no redirect and no return URL. The customer stays on our page,
 *    sees the account details, and we confirm by webhook (or by polling the order).
 *  - Webhooks are authenticated with HMAC-SHA256 over `${timestamp}.${rawBody}`, not
 *    with a signature embedded in the payload.
 *
 * The VA flow needs a short order code: SePay rejects anything over 15 characters, so the
 * caller cannot reuse the 35-character internal `txnRef`. `createVirtualAccountPayment`
 * therefore takes the provider-facing code explicitly.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type {
  PaymentCallbackResult,
  PaymentGateway,
  PaymentGatewayRequest,
  PaymentQueryRequest,
  PaymentQueryResult,
  ProcessPaymentCallbackData,
} from "../../business/interfaces/payment.interface.js";
import {
  CircuitBreaker,
  CircuitBreakerError,
  CircuitBreakerTimeoutError,
} from "../resilience/circuit-breaker.js";
import { executeWithRetry } from "../resilience/retry.js";
import {
  SEPAY_ORDER_CODE_MAX_LENGTH,
  type SepayGatewayPort,
  type SepayVirtualAccountDetails,
  type SepayWebhookBody,
} from "../../business/interfaces/payment.interface.js";

/**
 * The canonical definitions now live in the business interface layer, because that is who
 * consumes them. Re-exported here so existing imports keep working.
 */
export { SEPAY_ORDER_CODE_MAX_LENGTH };
export type { SepayVirtualAccountDetails, SepayWebhookBody };
export type SepayVirtualAccount = SepayVirtualAccountDetails;
/** Webhook timestamps older than this are rejected to blunt replay attacks. */
export const SEPAY_WEBHOOK_TOLERANCE_SECONDS = 300;

export interface SepayConfig {
  /** Bearer token from my.sepay.vn (API Access), used for v2 REST calls. */
  accessKey?: string | undefined;
  /** Secret configured on the webhook; used for HMAC verification. */
  webhookSecret?: string | undefined;
  /** Bank account UUID that owns the virtual accounts. */
  bankAccountId?: string | undefined;
  /** Terminal ID issued by the bank (Vietcombank requires one). */
  terminalId?: string | undefined;
  apiBaseUrl?: string | undefined;
  merchantId?: string | undefined;
  secretKey?: string | undefined;
  timeoutMs?: number | undefined;
  /** Retry budget for the REST calls; the webhook path never retries (it would duplicate). */
  queryMaxAttempts?: number | undefined;
  queryRetryBaseMs?: number | undefined;
  queryRetryMaxMs?: number | undefined;
  queryTotalDeadlineMs?: number | undefined;
  breakerEnabled?: boolean | undefined;
  breakerTimeoutMs?: number | undefined;
  breakerErrorThresholdPercentage?: number | undefined;
  breakerResetTimeoutMs?: number | undefined;
  breakerVolumeThreshold?: number | undefined;
  breakerRollingWindowMs?: number | undefined;
}

/** Shape returned by POST /v2/bank-accounts/{ba}/orders. */
interface SepayOrderPayload {
  id?: unknown;
  order_code?: unknown;
  va_number?: unknown;
  va_holder_name?: unknown;
  amount?: unknown;
  status?: unknown;
  bank_name?: unknown;
  account_number?: unknown;
  account_holder_name?: unknown;
  expired_at?: unknown;
  paid_amount?: unknown;
}

/** Shape of the webhook SePay posts on an incoming transfer. */
function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value)) return Number(value);
  return undefined;
}

/** Positive numeric config, falling back when unset or nonsense. */
function positive(value: number | string | undefined, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Accepts the spellings env files actually use for a boolean flag. */
function flagValue(value: boolean | string | undefined, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "") return fallback;
    return !["0", "false", "no", "off"].includes(normalized);
  }
  return fallback;
}

/**
 * Separates "the provider says this was never paid" from "we could not find out".
 *
 * This distinction is the whole point of the exercise: an unreachable or unauthorised
 * API must leave the seat held, because releasing on uncertainty is how a paying
 * customer loses their ticket. Only an explicit answer from SePay may release.
 */
function unknownWith(
  errorCode: string,
  message: string,
  retryable: boolean,
  extra: Record<string, unknown> = {},
): PaymentQueryResult {
  return { outcome: "UNKNOWN", retryable, errorCode, message, ...extra } as PaymentQueryResult;
}

/**
 * Carries a transient failure into the circuit breaker.
 *
 * The breaker counts failures by catching a throw; a method that *returns* a failure
 * object is counted as a success. SePay's lookups and account creation report failures as
 * return values, so without this the breaker recorded every 503 as success and could never
 * open — measured: 16 consecutive provider errors left it CLOSED with failedCalls=0, while
 * VNPAY (which throws) opened correctly at the same volumes.
 *
 * Thrown only for failures that are the provider's fault (timeout, network, 429, 5xx). A
 * 401 is our own misconfiguration and would just re-open the breaker on every recovery
 * probe, so it is returned as an ordinary failure result instead.
 */
class SepayDependencyError<TResult> extends Error {
  constructor(public readonly result: TResult) {
    super("SePay dependency failure");
    this.name = "SepayDependencyError";
  }
}

/**
 * Whether a lookup failure is transient, i.e. worth counting against the provider.
 *
 * Deliberately narrow: "order not on the first page" and "awaiting transfer" are answers
 * the provider gave, not outages. Counting them would open the breaker during normal
 * business, which would stop reconciliation exactly when customers are mid-transfer.
 */
function isTransientQueryFailure(result: PaymentQueryResult): boolean {
  if (result.outcome !== "UNKNOWN") return false;
  if (
    result.errorCode === "SEPAY_NETWORK_ERROR" ||
    result.errorCode === "SEPAY_TIMEOUT"
  )
    return true;
  if (result.errorCode === "SEPAY_HTTP_ERROR") {
    const status = Number(result.responseCode);
    return status === 429 || status >= 500;
  }
  return false;
}

/** Transient account-creation failures, by the reason codes `createVirtualAccountOnce` returns. */
function isTransientAccountFailure(reason: string): boolean {
  return reason === "TIMEOUT" || reason === "NETWORK_ERROR" || /^HTTP_(429|5\d\d)$/.test(reason);
}

export class SepayGateway implements PaymentGateway, SepayGatewayPort {
  private readonly accessKey: string;
  private readonly webhookSecret: string;
  private readonly bankAccountId: string;
  private readonly terminalId: string;
  private readonly apiBaseUrl: string;
  private readonly merchantId: string;
  private readonly secretKey: string;
  private readonly timeoutMs: number;
  private readonly queryMaxAttempts: number;
  private readonly queryRetryBaseMs: number;
  private readonly queryRetryMaxMs: number;
  private readonly queryTotalDeadlineMs: number;
  /**
   * Guards the REST lookups, not the webhook.
   *
   * A webhook is pushed to us once and must be processed exactly as delivered, so retrying
   * it would risk duplicate confirmations. Outbound lookups are the opposite: they are safe
   * to repeat, and when SePay is degraded, hammering it makes the incident worse. One breaker
   * covers both the checkout and the lookup because they hit the same host — when SePay is
   * down, opening a virtual account fails too.
   */
  readonly breaker: CircuitBreaker<[string], unknown>;

  constructor(config: SepayConfig = {}) {
    // `API_ACCESS_KEY` is the name already present in this project's environment; the
    // SEPAY_-prefixed form is accepted so the variable is self-describing in new setups.
    this.accessKey =
      config.accessKey ??
      process.env.SEPAY_API_ACCESS_KEY ??
      process.env.API_ACCESS_KEY ??
      "";
    this.webhookSecret =
      config.webhookSecret ?? process.env.SEPAY_WEBHOOK_SECRET ?? "";
    this.bankAccountId =
      config.bankAccountId ??
      process.env.SEPAY_BANK_ACCOUNT_ID ??
      process.env.SEPAY_BA_XID ??
      "";
    this.terminalId = config.terminalId ?? process.env.SEPAY_TERMINAL_ID ?? "";
    this.apiBaseUrl = (
      config.apiBaseUrl ??
      process.env.SEPAY_API_BASE_URL ??
      "https://userapi-sandbox.sepay.vn/v2"
    ).replace(/\/+$/, "");
    // Payment-gateway credentials, kept for the hosted-checkout flow; the VA flow uses
    // the bearer token above instead.
    this.merchantId =
      config.merchantId ?? process.env.SEPAY_MERCHANT_ID ?? process.env.MERCHANT_ID ?? "";
    this.secretKey =
      config.secretKey ?? process.env.SEPAY_SECRET_KEY ?? process.env.SECRET_KEY ?? "";
    this.timeoutMs = config.timeoutMs ?? 15_000;
    this.queryMaxAttempts = positive(
      config.queryMaxAttempts ?? process.env.SEPAY_QUERY_MAX_ATTEMPTS,
      3,
    );
    this.queryRetryBaseMs = positive(
      config.queryRetryBaseMs ?? process.env.SEPAY_QUERY_RETRY_BASE_MS,
      200,
    );
    this.queryRetryMaxMs = positive(
      config.queryRetryMaxMs ?? process.env.SEPAY_QUERY_RETRY_MAX_MS,
      1_000,
    );
    this.queryTotalDeadlineMs = positive(
      config.queryTotalDeadlineMs ?? process.env.SEPAY_QUERY_TOTAL_DEADLINE_MS,
      8_000,
    );
    this.breaker = new CircuitBreaker<[string], unknown>({
      name: "SepayApiGateway",
      timeoutMs: positive(config.breakerTimeoutMs ?? process.env.SEPAY_BREAKER_TIMEOUT_MS, 10_000),
      errorThresholdPercentage: positive(
        config.breakerErrorThresholdPercentage ??
          process.env.SEPAY_BREAKER_ERROR_THRESHOLD,
        50,
      ),
      resetTimeoutMs: positive(
        config.breakerResetTimeoutMs ?? process.env.SEPAY_BREAKER_RESET_TIMEOUT_MS,
        10_000,
      ),
      volumeThreshold: positive(
        config.breakerVolumeThreshold ?? process.env.SEPAY_BREAKER_VOLUME_THRESHOLD,
        5,
      ),
      rollingWindowMs: positive(
        config.breakerRollingWindowMs ?? process.env.SEPAY_BREAKER_ROLLING_WINDOW_MS,
        10_000,
      ),
      enabled: flagValue(config.breakerEnabled ?? process.env.SEPAY_BREAKER_ENABLED, true),
    });
  }

  /**
   * VA payments are configured when the v2 API credentials and the owning bank account
   * are present. The webhook secret is checked separately, because a missing secret must
   * block webhook processing rather than silently accept every call.
   */
  isConfigured(): boolean {
    return Boolean(this.accessKey && this.bankAccountId);
  }

  /**
   * SePay is the enabled route by default; the switch exists so it can be turned off
   * symmetrically without touching code. Webhooks keep working while off, for the same
   * reason as VNPAY: a transfer already made has to be able to complete.
   */
  isEnabled(): boolean {
    const raw = process.env.SEPAY_ENABLED?.trim().toLowerCase();
    if (raw === undefined || raw === "") return true;
    return !["0", "false", "no", "off"].includes(raw);
  }

  /** VNPAY's redirect URL has no VA equivalent; callers must use createVirtualAccount. */
  createPaymentUrl(_data: PaymentGatewayRequest): string {
    throw new Error(
      "SePay uses virtual accounts, not a redirect page; call createVirtualAccount() instead",
    );
  }

  /**
   * Verifies the HMAC-SHA256 signature SePay attaches to webhooks.
   *
   * Signs `${timestamp}.${rawBody}` — the raw bytes, not a re-serialised object, because
   * any difference in key order or whitespace changes the digest. Requires the raw body
   * to be captured before JSON parsing (see the route).
   */
  verifyWebhookSignature(input: {
    rawBody: Buffer | string;
    signature: string | undefined;
    timestamp: string | undefined;
    nowSeconds?: number;
  }): boolean {
    if (!this.webhookSecret) return false;
    if (!input.signature || !input.timestamp) return false;

    const timestamp = Number(input.timestamp);
    if (!Number.isFinite(timestamp)) return false;

    const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
    if (Math.abs(now - timestamp) > SEPAY_WEBHOOK_TOLERANCE_SECONDS) return false;

    const body = typeof input.rawBody === "string" ? input.rawBody : input.rawBody.toString("utf8");
    const expected =
      "sha256=" + createHmac("sha256", this.webhookSecret).update(`${timestamp}.${body}`).digest("hex");

    const received = input.signature.trim().toLowerCase();
    if (received.length !== expected.length) return false;
    try {
      return timingSafeEqual(Buffer.from(received), Buffer.from(expected));
    } catch {
      return false;
    }
  }

  /**
   * Creates a virtual account for one booking.
   *
   * Returns the account details the customer must transfer to, or an explicit failure so
   * the caller can fall back rather than leave the customer staring at a blank page.
   */
  async createVirtualAccount(input: {
    orderCode: string;
    amount: number;
  }): Promise<{ ok: true; account: SepayVirtualAccount } | { ok: false; reason: string }> {
    if (!this.isConfigured()) return { ok: false, reason: "SEPAY_NOT_CONFIGURED" };
    if (input.orderCode.length > SEPAY_ORDER_CODE_MAX_LENGTH)
      return { ok: false, reason: "ORDER_CODE_TOO_LONG" };
    if (!Number.isFinite(input.amount) || input.amount <= 0)
      return { ok: false, reason: "INVALID_AMOUNT" };

    const url = `${this.apiBaseUrl}/bank-accounts/${encodeURIComponent(this.bankAccountId)}/orders`;
    const body: Record<string, unknown> = {
      order_code: input.orderCode,
      amount: Math.round(input.amount),
    };
    // Only some banks (e.g. Vietcombank) issue a terminal id; omit it when absent.
    if (this.terminalId) body["tid"] = this.terminalId;

    try {
      /**
       * Retried inside the breaker for the same reason as the lookup: a transient 429 or
       * 5xx when opening the account should not fail the customer's checkout. The same
       * order code is reused across attempts, so a retry cannot create two accounts for one
       * order — SePay rejects a duplicate code.
       *
       * Transient failures are thrown so the breaker counts them; returning them would be
       * scored as success and the breaker would never open.
       */
      return (await this.breaker.execute(
        async () => {
          const result = await executeWithRetry(() => this.createVirtualAccountOnce(url, body, input), {
            maxAttempts: this.queryMaxAttempts,
            baseDelayMs: this.queryRetryBaseMs,
            maxDelayMs: this.queryRetryMaxMs,
            totalDeadlineMs: this.queryTotalDeadlineMs,
            shouldRetry: (result) => !result.ok && isTransientAccountFailure(result.reason),
          });
          if (!result.ok && isTransientAccountFailure(result.reason))
            throw new SepayDependencyError(result);
          return result;
        },
        "createVirtualAccount",
      )) as { ok: true; account: SepayVirtualAccount } | { ok: false; reason: string };
    } catch (error) {
      if (error instanceof SepayDependencyError)
        return (error as SepayDependencyError<{ ok: false; reason: string }>).result;
      if (error instanceof CircuitBreakerError)
        return { ok: false, reason: "CIRCUIT_OPEN" };
      if (error instanceof CircuitBreakerTimeoutError)
        return { ok: false, reason: "CIRCUIT_TIMEOUT" };
      return { ok: false, reason: "NETWORK_ERROR" };
    }
  }

  private async createVirtualAccountOnce(
    url: string,
    body: Record<string, unknown>,
    input: { orderCode: string; amount: number },
  ): Promise<{ ok: true; account: SepayVirtualAccount } | { ok: false; reason: string }> {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.accessKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!response.ok) {
        // 401/403 mean "we are not allowed to ask", never "not paid".
        return { ok: false, reason: `HTTP_${response.status}` };
      }

      const payload = (await response.json()) as { data?: SepayOrderPayload };
      const data = payload.data;
      const virtualAccountNumber = asString(data?.va_number);
      const orderId = asString(data?.id);
      if (!virtualAccountNumber || !orderId) return { ok: false, reason: "MALFORMED_RESPONSE" };

      return {
        ok: true,
        account: {
          orderCode: asString(data?.order_code) ?? input.orderCode,
          orderId,
          virtualAccountNumber,
          virtualAccountHolder: asString(data?.va_holder_name) ?? "",
          bankName: asString(data?.bank_name) ?? "",
          amount: asNumber(data?.amount) ?? input.amount,
          expiresAt: asString(data?.expired_at) ?? null,
        },
      };
    } catch (error) {
      const code =
        error instanceof Error && error.name === "TimeoutError" ? "TIMEOUT" : "NETWORK_ERROR";
      return { ok: false, reason: code };
    }
  }

  /**
   * Looks an order up by its provider order code.
   *
   * The documented endpoint takes UUIDs (bank account + order), but listing by bank
   * account is the reliable way to find an order from the code we generated, so this
   * scans the recent page and matches on `order_code`.
   */
  async queryPayment(data: PaymentQueryRequest): Promise<PaymentQueryResult> {
    if (!this.isConfigured()) return unknownWith("SEPAY_NOT_CONFIGURED", "SePay is not configured", false);

    /**
     * Wrapped in the breaker and retried on transient failures only.
     *
     * A 429 or 5xx from SePay is worth repeating; a 401 is not, because our credentials will
     * still be wrong on the next attempt. When SePay is genuinely down, the breaker opens and
     * the reconciliation worker stops calling it — querying a failing dependency from a
     * polling loop is how an outage turns into a self-inflicted one.
     */
    try {
      return (await this.breaker.execute(
        async () => {
          const result = await executeWithRetry(() => this.queryPaymentOnce(data), {
            maxAttempts: this.queryMaxAttempts,
            baseDelayMs: this.queryRetryBaseMs,
            maxDelayMs: this.queryRetryMaxMs,
            totalDeadlineMs: this.queryTotalDeadlineMs,
            shouldRetry: (result) =>
              result.outcome === "UNKNOWN" &&
              result.errorCode === "SEPAY_HTTP_ERROR" &&
              (result.responseCode === "429" ||
                Number(result.responseCode) >= 500),
          });
          /**
           * Report a provider outage to the breaker, which only counts thrown errors.
           * Returning the failure here would be scored as a success and the breaker would
           * never open (it was measured doing exactly that).
           */
          if (isTransientQueryFailure(result)) throw new SepayDependencyError(result);
          return result;
        },
        "queryPayment",
      )) as PaymentQueryResult;
    } catch (error) {
      // The thrown value carries the real result; hand it back unchanged.
      if (error instanceof SepayDependencyError)
        return (error as SepayDependencyError<PaymentQueryResult>).result;
      if (error instanceof CircuitBreakerError)
        return unknownWith("SEPAY_NETWORK_ERROR", `Circuit open: ${error.message}`, true);
      if (error instanceof CircuitBreakerTimeoutError)
        return unknownWith("SEPAY_TIMEOUT", `Circuit timeout: ${error.message}`, true);
      const code =
        error instanceof Error && error.name === "TimeoutError" ? "TIMEOUT" : "NETWORK_ERROR";
      return unknownWith(`SEPAY_${code}`, "SePay order lookup failed", true);
    }
  }

  private async queryPaymentOnce(data: PaymentQueryRequest): Promise<PaymentQueryResult> {
    const url = `${this.apiBaseUrl}/bank-accounts/${encodeURIComponent(
      this.bankAccountId,
    )}/orders?per_page=100&created_at_sort=desc`;

    try {
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${this.accessKey}` },
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!response.ok)
        return unknownWith(
          "SEPAY_HTTP_ERROR",
          `SePay order lookup returned HTTP ${response.status}`,
          response.status === 429 || response.status >= 500,
          { responseCode: String(response.status) },
        );

      const payload = (await response.json()) as { data?: SepayOrderPayload[] };
      const orders = Array.isArray(payload.data) ? payload.data : [];
      const match = orders.find((order) => asString(order.order_code) === data.txnRef);

      // Absence here is NOT proof of non-payment: the list is paginated and the order may
      // simply fall outside the page. Treat it as unknown so the seat stays held.
      if (!match) return unknownWith("SEPAY_ORDER_NOT_LISTED", "Order not on the first page", true);

      const status = asString(match.status) ?? "";
      const paidAmount = asNumber(match.paid_amount) ?? 0;

      if (status === "Paid" || paidAmount > 0) {
        const callbackData: ProcessPaymentCallbackData = {
          txnRef: data.txnRef,
          amount: data.amount,
          responseCode: "00",
          transactionStatus: "PAID",
          source: "QUERY",
        };
        return { outcome: "SUCCESS", data: callbackData, retryable: false };
      }
      if (status === "Cancelled" || status === "Expired") {
        const callbackData: ProcessPaymentCallbackData = {
          txnRef: data.txnRef,
          amount: data.amount,
          responseCode: "02",
          transactionStatus: status.toUpperCase(),
          source: "QUERY",
        };
        return { outcome: "FINAL_FAILURE", data: callbackData, retryable: false };
      }
      // Pending: the customer simply has not transferred yet.
      return unknownWith("SEPAY_ORDER_PENDING", "Order is awaiting transfer", true);
    } catch (error) {
      const code =
        error instanceof Error && error.name === "TimeoutError" ? "TIMEOUT" : "NETWORK_ERROR";
      return unknownWith(`SEPAY_${code}`, "SePay order lookup failed", true);
    }
  }

  /**
   * Interprets an authenticated webhook body.
   *
   * Only an inbound transfer (`transferType === "in"`) that matches our order code counts
   * as payment. Everything else is reported as not-an-order-payment so the caller can
   * ignore it without guessing.
   */
  parseTransfer(body: SepayWebhookBody): ProcessPaymentCallbackData | null {
    if (body.transferType !== "in") return null;
    const code = asString(body.code ?? undefined);
    const amount = asNumber(body.transferAmount);
    if (!code || amount === undefined) return null;

    return {
      txnRef: code,
      amount,
      responseCode: "00",
      transactionStatus: "PAID",
      source: "IPN",
      ...(body.referenceCode ? { transactionNo: body.referenceCode } : {}),
      ...(body.gateway ? { bankCode: body.gateway } : {}),
    };
  }

  verifyCallback(_params: Record<string, string>): boolean {
    // SePay VA has no redirect callback; authenticity comes from the webhook signature.
    return false;
  }
}

export type { PaymentCallbackResult };
