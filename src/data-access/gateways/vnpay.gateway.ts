import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type {
  PaymentGateway,
  PaymentGatewayRequest,
  PaymentQueryRequest,
  PaymentQueryResult,
  ProcessPaymentCallbackData,
} from "../../business/interfaces/payment.interface.js";
import { parseVnpayDate } from "../../business/utils/vnpay-date.util.js";
import {
  CircuitBreaker,
  CircuitBreakerError,
  CircuitBreakerTimeoutError,
} from "../resilience/circuit-breaker.js";
import { executeWithRetry } from "../resilience/retry.js";

interface VnpayConfig {
  tmnCode?: string | undefined;
  hashSecret?: string | undefined;
  paymentUrl?: string | undefined;
  returnUrl?: string | undefined;
  queryUrl?: string | undefined;
  queryTimeoutMs?: number | undefined;
  queryMaxAttempts?: number | undefined;
  queryRetryBaseMs?: number | undefined;
  queryRetryMaxMs?: number | undefined;
  queryTotalDeadlineMs?: number | undefined;
  queryIpAddress?: string | undefined;
  breakerEnabled?: boolean | undefined;
  breakerTimeoutMs?: number | undefined;
  breakerErrorThresholdPercentage?: number | undefined;
  breakerResetTimeoutMs?: number | undefined;
  breakerVolumeThreshold?: number | undefined;
  breakerRollingWindowMs?: number | undefined;
}

type VnpayQueryResponse = Record<string, unknown>;

class VnpayInvalidResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VnpayInvalidResponseError";
  }
}

class VnpayDependencyError extends Error {
  constructor(public readonly result: PaymentQueryResult) {
    super(
      result.outcome === "UNKNOWN"
        ? result.message ?? "VNPAY QueryDR dependency failure"
        : "VNPAY QueryDR dependency failure",
    );
    this.name = "VnpayDependencyError";
  }
}

const QUERY_RESPONSE_SIGNATURE_FIELDS = [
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

const FINAL_FAILED_TRANSACTION_STATUSES = new Set(["02", "07", "09"]);
/**
 * "Không tìm thấy giao dịch yêu cầu" — the gateway answered definitively that no
 * transaction exists for this txnRef. This is what an abandoned checkout looks like,
 * so it is reported as NOT_FOUND rather than UNKNOWN. It must NOT be in the retryable
 * set: retrying it inside one call would only waste the attempt budget on a definitive
 * answer. The caller decides whether to confirm it once more before releasing.
 */
const TRANSACTION_NOT_FOUND_RESPONSE_CODE = "91";
const RETRYABLE_QUERY_RESPONSE_CODES = new Set(["94", "99"]);

function encode(value: string): string {
  return encodeURIComponent(value).replace(/%20/g, "+");
}

function canonicalQuery(params: Record<string, string>): string {
  return Object.keys(params)
    .sort()
    .map((key) => `${encode(key)}=${encode(params[key] ?? "")}`)
    .join("&");
}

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
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}${get("month")}${get("day")}${get("hour")}${get("minute")}${get("second")}`;
}

function hmacSha512(secret: string, data: string): string {
  return createHmac("sha512", secret).update(data, "utf8").digest("hex");
}

function safeHashEquals(receivedHash: string, expectedHash: string): boolean {
  const received = Buffer.from(receivedHash.toLowerCase(), "utf8");
  const expected = Buffer.from(expectedHash.toLowerCase(), "utf8");
  return received.length === expected.length && timingSafeEqual(received, expected);
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function positiveNumber(value: number | string | undefined, fallback: number): number {
  const parsed = Number(value ?? fallback);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function positiveInteger(value: number | string | undefined, fallback: number): number {
  return Math.max(1, Math.floor(positiveNumber(value, fallback)));
}

/**
 * Reads a boolean flag from config or environment.
 *
 * Accepts the spellings operations actually write in env files (`0`, `false`, `no`, `off`),
 * because a flag that silently stays on when someone writes `VNPAY_ENABLED=0` is worse than
 * having no flag at all — the operator believes they disabled it.
 */
function booleanValue(value: boolean | string | undefined, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "") return fallback;
    return !["0", "false", "no", "off"].includes(normalized);
  }
  return fallback;
}

function shouldRetryQueryImmediately(result: PaymentQueryResult): boolean {
  if (result.outcome !== "UNKNOWN") return false;
  if (result.errorCode === "VNPAY_NETWORK_ERROR" || result.errorCode === "VNPAY_TIMEOUT") {
    return true;
  }
  if (result.errorCode === "VNPAY_HTTP_ERROR") {
    const status = Number(result.responseCode);
    return status === 429 || status >= 500;
  }
  return result.responseCode === "99";
}

export class VnpayGateway implements PaymentGateway {
  public readonly breaker: CircuitBreaker<[PaymentQueryRequest], PaymentQueryResult>;

  private readonly tmnCode: string;
  private readonly hashSecret: string;
  private readonly paymentUrl: string;
  private readonly returnUrl: string;
  private readonly queryUrl: string;
  private readonly queryTimeoutMs: number;
  private readonly queryMaxAttempts: number;
  private readonly queryRetryBaseMs: number;
  private readonly queryRetryMaxMs: number;
  private readonly queryTotalDeadlineMs: number;
  private readonly queryIpAddress: string;

  constructor(config: VnpayConfig = {}) {
    this.tmnCode = config.tmnCode ?? process.env.VNPAY_TMN_CODE ?? "";
    this.hashSecret = config.hashSecret ?? process.env.VNPAY_HASH_SECRET ?? "";
    this.paymentUrl = config.paymentUrl ?? process.env.VNPAY_PAYMENT_URL ?? "https://sandbox.vnpayment.vn/paymentv2/vpcpay.html";
    this.returnUrl = config.returnUrl ?? process.env.VNPAY_RETURN_URL ?? "";
    this.queryUrl = config.queryUrl ?? process.env.VNPAY_QUERY_URL ?? "https://sandbox.vnpayment.vn/merchant_webapi/api/transaction";
    this.queryTimeoutMs = positiveNumber(
      config.queryTimeoutMs ?? process.env.VNPAY_QUERY_TIMEOUT_MS,
      1500,
    );
    this.queryMaxAttempts = positiveInteger(
      config.queryMaxAttempts ?? process.env.VNPAY_QUERY_MAX_ATTEMPTS,
      3,
    );
    this.queryRetryBaseMs = positiveNumber(
      config.queryRetryBaseMs ?? process.env.VNPAY_QUERY_RETRY_BASE_MS,
      200,
    );
    this.queryRetryMaxMs = positiveNumber(
      config.queryRetryMaxMs ?? process.env.VNPAY_QUERY_RETRY_MAX_MS,
      1000,
    );
    this.queryTotalDeadlineMs = positiveNumber(
      config.queryTotalDeadlineMs ?? process.env.VNPAY_QUERY_TOTAL_DEADLINE_MS,
      5000,
    );
    this.queryIpAddress = config.queryIpAddress ?? process.env.VNPAY_QUERY_IP ?? "127.0.0.1";
    this.breaker = new CircuitBreaker<[PaymentQueryRequest], PaymentQueryResult>({
      name: "VnpayQueryGateway",
      timeoutMs: positiveNumber(
        config.breakerTimeoutMs ?? process.env.VNPAY_BREAKER_TIMEOUT_MS,
        this.queryTotalDeadlineMs + 500,
      ),
      errorThresholdPercentage: positiveNumber(
        config.breakerErrorThresholdPercentage ?? process.env.VNPAY_BREAKER_ERROR_THRESHOLD,
        50,
      ),
      resetTimeoutMs: positiveNumber(
        config.breakerResetTimeoutMs ?? process.env.VNPAY_BREAKER_RESET_TIMEOUT_MS,
        10_000,
      ),
      volumeThreshold: positiveInteger(
        config.breakerVolumeThreshold ?? process.env.VNPAY_BREAKER_VOLUME_THRESHOLD,
        5,
      ),
      rollingWindowMs: positiveNumber(
        config.breakerRollingWindowMs ?? process.env.VNPAY_BREAKER_ROLLING_WINDOW_MS,
        10_000,
      ),
      enabled: booleanValue(
        config.breakerEnabled ?? process.env.VNPAY_BREAKER_ENABLED,
        true,
      ),
    });
  }

  isConfigured(): boolean {
    return Boolean(this.tmnCode && this.hashSecret && this.returnUrl);
  }

  /**
   * Administrative off-switch, independent of configuration.
   *
   * Defaults to enabled so nothing changes unless someone asks. While off, no new checkout
   * is created but existing IPN callbacks are still verified and applied — a payment made
   * before the switch-off must still be able to complete.
   */
  isEnabled(): boolean {
    return booleanValue(process.env.VNPAY_ENABLED, true);
  }

  createPaymentUrl(data: PaymentGatewayRequest): string {
    if (!this.isConfigured()) throw new Error("VNPAY_NOT_CONFIGURED");

    const params: Record<string, string> = {
      vnp_Version: "2.1.0",
      vnp_Command: "pay",
      vnp_TmnCode: this.tmnCode,
      vnp_Amount: String(Math.round(data.amount * 100)),
      vnp_CurrCode: "VND",
      vnp_TxnRef: data.txnRef,
      vnp_OrderInfo: data.orderInfo,
      vnp_OrderType: "other",
      vnp_Locale: data.locale ?? "vn",
      vnp_ReturnUrl: this.returnUrl,
      vnp_IpAddr: data.ipAddress,
      vnp_CreateDate: formatVnpayDate(data.createdAt ?? new Date()),
      vnp_ExpireDate: formatVnpayDate(data.expireAt),
    };
    if (data.bankCode) params.vnp_BankCode = data.bankCode;

    const query = canonicalQuery(params);
    const secureHash = hmacSha512(this.hashSecret, query);
    return `${this.paymentUrl}?${query}&vnp_SecureHash=${secureHash}`;
  }

  verifyCallback(params: Record<string, string>): boolean {
    if (!this.hashSecret) return false;
    const receivedHash = params.vnp_SecureHash;
    if (!receivedHash) return false;

    const signedParams = Object.fromEntries(
      Object.entries(params).filter(([key]) => key !== "vnp_SecureHash" && key !== "vnp_SecureHashType"),
    );
    const expectedHash = hmacSha512(this.hashSecret, canonicalQuery(signedParams));
    return safeHashEquals(receivedHash, expectedHash);
  }

  async queryPayment(data: PaymentQueryRequest): Promise<PaymentQueryResult> {
    if (!this.tmnCode || !this.hashSecret || !this.queryUrl) {
      return {
        outcome: "UNKNOWN",
        retryable: false,
        errorCode: "VNPAY_NOT_CONFIGURED",
        message: "VNPAY QueryDR is not configured",
      };
    }

    try {
      return await this.breaker.execute(async (input) => {
        const result = await this.queryPaymentWithRetry(input);
        if (shouldRetryQueryImmediately(result)) {
          throw new VnpayDependencyError(result);
        }
        return result;
      }, data);
    } catch (error) {
      if (error instanceof VnpayDependencyError) return error.result;
      if (error instanceof CircuitBreakerError) {
        return {
          outcome: "UNKNOWN",
          retryable: true,
          errorCode: "VNPAY_CIRCUIT_OPEN",
          message: error.message,
        };
      }
      if (error instanceof CircuitBreakerTimeoutError) {
        return {
          outcome: "UNKNOWN",
          retryable: true,
          errorCode: "VNPAY_CIRCUIT_TIMEOUT",
          message: error.message,
        };
      }
      throw error;
    }
  }

  private queryPaymentWithRetry(data: PaymentQueryRequest): Promise<PaymentQueryResult> {
    return executeWithRetry(
      ({ remainingMs }) => this.queryPaymentOnce(data, Math.min(this.queryTimeoutMs, remainingMs)),
      {
        maxAttempts: this.queryMaxAttempts,
        baseDelayMs: this.queryRetryBaseMs,
        maxDelayMs: this.queryRetryMaxMs,
        totalDeadlineMs: this.queryTotalDeadlineMs,
        shouldRetry: shouldRetryQueryImmediately,
      },
    );
  }

  private async queryPaymentOnce(
    data: PaymentQueryRequest,
    timeoutMs: number,
  ): Promise<PaymentQueryResult> {
    const requestId = randomUUID().replaceAll("-", "");
    const createDate = formatVnpayDate(new Date());
    const transactionDate = formatVnpayDate(data.createdAt);
    const orderInfo = `Query transaction ${data.txnRef}`;
    const signatureData = [
      requestId,
      "2.1.0",
      "querydr",
      this.tmnCode,
      data.txnRef,
      transactionDate,
      createDate,
      this.queryIpAddress,
      orderInfo,
    ].join("|");

    const body: Record<string, string> = {
      vnp_RequestId: requestId,
      vnp_Version: "2.1.0",
      vnp_Command: "querydr",
      vnp_TmnCode: this.tmnCode,
      vnp_TxnRef: data.txnRef,
      vnp_OrderInfo: orderInfo,
      vnp_TransactionDate: transactionDate,
      vnp_CreateDate: createDate,
      vnp_IpAddr: this.queryIpAddress,
      vnp_SecureHash: hmacSha512(this.hashSecret, signatureData),
    };
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
    try {
      const response = await fetch(this.queryUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        return {
          outcome: "UNKNOWN",
          retryable: response.status === 429 || response.status >= 500,
          errorCode: "VNPAY_HTTP_ERROR",
          responseCode: String(response.status),
          message: `VNPAY QueryDR returned HTTP ${response.status}`,
        };
      }

      const parsed: unknown = await response.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new VnpayInvalidResponseError("Response body is not an object");
      }
      return this.mapQueryResponse(parsed as VnpayQueryResponse, data);
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        return {
          outcome: "UNKNOWN",
          retryable: true,
          errorCode: "VNPAY_TIMEOUT",
          message: `VNPAY QueryDR exceeded ${Math.max(1, timeoutMs)} ms`,
        };
      }
      if (error instanceof SyntaxError || error instanceof VnpayInvalidResponseError) {
        return {
          outcome: "UNKNOWN",
          retryable: false,
          errorCode: "VNPAY_INVALID_RESPONSE",
          message: error.message,
        };
      }
      /**
       * Surface the underlying network code. `errorCode` alone says "network error",
       * which cannot distinguish an unresolvable host (ENOTFOUND), a refused
       * connection (ECONNREFUSED), a silently dropped packet (ETIMEDOUT) or a reset.
       * Those need different fixes, and on hosts without a shell this code is the only
       * way to tell them apart.
       */
      const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
      const networkCode =
        typeof cause?.code === "string"
          ? cause.code
          : typeof (error as { code?: unknown } | null)?.code === "string"
            ? ((error as { code?: string }).code as string)
            : undefined;
      return {
        outcome: "UNKNOWN",
        retryable: true,
        errorCode: "VNPAY_NETWORK_ERROR",
        ...(networkCode ? { responseCode: networkCode } : {}),
        message:
          networkCode ??
          (error instanceof Error ? error.message : "VNPAY network request failed"),
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  private mapQueryResponse(
    payload: VnpayQueryResponse,
    data: PaymentQueryRequest,
  ): PaymentQueryResult {
    const responseHash = stringField(payload.vnp_SecureHash);
    const responseSignatureData = QUERY_RESPONSE_SIGNATURE_FIELDS
      .map((field) => stringField(payload[field]))
      .join("|");
    if (!responseHash || !safeHashEquals(responseHash, hmacSha512(this.hashSecret, responseSignatureData))) {
      return {
        outcome: "UNKNOWN",
        retryable: false,
        errorCode: "VNPAY_INVALID_SIGNATURE",
        message: "VNPAY QueryDR response signature is invalid",
      };
    }

    const responseCode = stringField(payload.vnp_ResponseCode);
    const transactionStatus = stringField(payload.vnp_TransactionStatus);
    const amount = Number(stringField(payload.vnp_Amount)) / 100;
    const common = {
      responseCode,
      transactionStatus,
      transactionNo: stringField(payload.vnp_TransactionNo) || undefined,
      bankCode: stringField(payload.vnp_BankCode) || undefined,
      payDate: parseVnpayDate(stringField(payload.vnp_PayDate)),
      message: stringField(payload.vnp_Message) || undefined,
    };
    const callbackData: ProcessPaymentCallbackData = {
      txnRef: data.txnRef,
      amount: data.amount,
      responseCode,
      transactionStatus,
      source: "QUERY",
      ...(common.transactionNo !== undefined ? { transactionNo: common.transactionNo } : {}),
      ...(common.bankCode !== undefined ? { bankCode: common.bankCode } : {}),
      ...(common.payDate !== undefined ? { payDate: common.payDate } : {}),
    };

    if (
      stringField(payload.vnp_TmnCode) !== this.tmnCode ||
      stringField(payload.vnp_TxnRef) !== data.txnRef
    ) {
      return {
        outcome: "UNKNOWN",
        retryable: false,
        ...common,
        errorCode: "VNPAY_INVALID_RESPONSE",
        message: "VNPAY QueryDR response does not match the requested transaction",
      };
    }

    if (responseCode === "00" && amount !== data.amount) {
      return {
        outcome: "UNKNOWN",
        retryable: false,
        ...common,
        errorCode: "VNPAY_INVALID_RESPONSE",
        message: "VNPAY QueryDR response amount does not match the payment",
      };
    }

    if (responseCode === "00" && transactionStatus === "00") {
      return { outcome: "SUCCESS", data: callbackData, retryable: false };
    }
    if (responseCode === "00" && FINAL_FAILED_TRANSACTION_STATUSES.has(transactionStatus)) {
      return { outcome: "FINAL_FAILURE", data: callbackData, retryable: false };
    }
    if (responseCode === TRANSACTION_NOT_FOUND_RESPONSE_CODE) {
      return {
        outcome: "NOT_FOUND",
        retryable: false,
        responseCode,
        message: common.message ?? "VNPAY reports no transaction for this reference",
      };
    }

    return {
      outcome: "UNKNOWN",
      retryable: responseCode === "00" || RETRYABLE_QUERY_RESPONSE_CODES.has(responseCode),
      ...common,
    };
  }
}
