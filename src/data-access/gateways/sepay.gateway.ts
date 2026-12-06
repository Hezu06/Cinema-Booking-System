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

/** SePay rejects order_code longer than this. */
export const SEPAY_ORDER_CODE_MAX_LENGTH = 15;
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
export interface SepayWebhookBody {
  id?: number | string;
  gateway?: string;
  transactionDate?: string;
  accountNumber?: string;
  subAccount?: string;
  code?: string | null;
  content?: string;
  transferType?: string;
  transferAmount?: number;
  accumulated?: number;
  referenceCode?: string;
}

export interface SepayVirtualAccount {
  orderCode: string;
  orderId: string;
  virtualAccountNumber: string;
  virtualAccountHolder: string;
  bankName: string;
  amount: number;
  /** ISO timestamp after which the VA is no longer payable. */
  expiresAt: string | null;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value)) return Number(value);
  return undefined;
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

export class SepayGateway implements PaymentGateway {
  private readonly accessKey: string;
  private readonly webhookSecret: string;
  private readonly bankAccountId: string;
  private readonly terminalId: string;
  private readonly apiBaseUrl: string;
  private readonly merchantId: string;
  private readonly secretKey: string;
  private readonly timeoutMs: number;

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
  }

  /**
   * VA payments are configured when the v2 API credentials and the owning bank account
   * are present. The webhook secret is checked separately, because a missing secret must
   * block webhook processing rather than silently accept every call.
   */
  isConfigured(): boolean {
    return Boolean(this.accessKey && this.bankAccountId);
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
