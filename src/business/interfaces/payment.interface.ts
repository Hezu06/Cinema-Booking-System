import type { PaymentView } from "../models/payment.model.js";

export interface PaymentBookingContext {
  id: string;
  userId: string;
  bookingCode: string;
  totalAmount: number;
  status: "PENDING" | "CONFIRMED" | "CANCELLED" | "EXPIRED";
  expiresAt: Date | null;
}
export interface CreatePaymentData {
  bookingId: string;
  txnRef: string;
  amount: number;
}
export interface PaymentGatewayRequest {
  txnRef: string;
  amount: number;
  orderInfo: string;
  ipAddress: string;
  expireAt: Date;
  createdAt?: Date | undefined;
  locale?: "vn" | "en" | undefined;
  bankCode?: "" | string | undefined;
}
export interface PaymentQueryRequest {
  txnRef: string;
  amount: number;
  createdAt: Date;
}
export type PaymentQueryErrorCode =
  | "VNPAY_NOT_CONFIGURED"
  | "VNPAY_HTTP_ERROR"
  | "VNPAY_NETWORK_ERROR"
  | "VNPAY_TIMEOUT"
  | "VNPAY_CIRCUIT_OPEN"
  | "VNPAY_CIRCUIT_TIMEOUT"
  | "VNPAY_INVALID_RESPONSE"
  | "VNPAY_INVALID_SIGNATURE"
  | "SEPAY_NOT_CONFIGURED"
  | "SEPAY_HTTP_ERROR"
  | "SEPAY_NETWORK_ERROR"
  | "SEPAY_TIMEOUT"
  /** The provider found the order and reports it as awaiting transfer: a definitive "not paid yet". */
  | "SEPAY_ORDER_PENDING"
  /** Absent from the first page of results — not proof of absence, so it stays uncertain. */
  | "SEPAY_ORDER_NOT_LISTED";
export type PaymentQueryResult =
  | {
      outcome: "UNKNOWN";
      retryable?: boolean | undefined;
      responseCode?: string | undefined;
      transactionStatus?: string | undefined;
      transactionNo?: string | undefined;
      bankCode?: string | undefined;
      payDate?: Date | undefined;
      message?: string | undefined;
      errorCode?: PaymentQueryErrorCode | undefined;
    }
  | {
      outcome: "SUCCESS" | "FINAL_FAILURE";
      data: ProcessPaymentCallbackData;
      retryable?: false | undefined;
    }
  /**
   * The gateway is reachable and answered, but no transaction exists for this txnRef
   * (VNPAY `vnp_ResponseCode = "91"`, "Không tìm thấy giao dịch yêu cầu").
   *
   * This is deliberately distinct from `UNKNOWN`: `UNKNOWN` means "we could not learn
   * the answer" (timeout, circuit open, 5xx, code 99), so the reservation must be kept.
   * `NOT_FOUND` means "the gateway says this payment was never attempted", which is the
   * normal outcome when a customer abandons checkout, so it is the only UNKNOWN-family
   * result that may eventually release the seats.
   *
   * Release is never immediate: a single 91 can reflect replication lag on the gateway
   * side, so callers must confirm a second time before concluding.
   */
  | {
      outcome: "NOT_FOUND";
      retryable?: false | undefined;
      responseCode?: string | undefined;
      message?: string | undefined;
    };
export interface PaymentGateway {
  isConfigured(): boolean;
  /**
   * Whether this provider may be used for *new* checkouts.
   *
   * Separate from `isConfigured` on purpose: a provider can be correctly configured but
   * administratively switched off (an incident, or a provider whose sandbox is unusable).
   * Its callbacks must keep being processed either while it is off — a payment already
   * made has to complete — so this only gates checkout creation.
   */
  isEnabled(): boolean;
  createPaymentUrl(data: PaymentGatewayRequest): string;
  verifyCallback(params: Record<string, string>): boolean;
  // Optional for compatibility with Chang's older test doubles. A missing query
  // capability produces UNKNOWN and retains the reservation for manual review.
  queryPayment?(data: PaymentQueryRequest): Promise<PaymentQueryResult>;
}
export interface ProcessPaymentCallbackData {
  txnRef: string;
  amount: number;
  responseCode: string;
  transactionStatus: string;
  transactionNo?: string | undefined;
  bankCode?: string | undefined;
  payDate?: Date | undefined;
  source?: "IPN" | "QUERY" | undefined;
  leaseToken?: string | undefined;
}
export interface PaymentCallbackResult {
  rspCode: "00" | "01" | "02" | "04" | "97";
  message: string;
  payment?: PaymentView | undefined;
  newlyConfirmed?: boolean | undefined;
}
export interface CheckoutData {
  userId: string;
  bookingId: string;
  key: string;
  bankCode?: string | undefined;
}
export interface PaymentRepository {
  findBookingContext(bookingId: string): Promise<PaymentBookingContext | null>;
  createOrReuseCheckout(
    data: CheckoutData,
    sign: (
      payment: PaymentView,
      bookingCode: string,
      expiresAt: Date,
    ) => string,
  ): Promise<{ payment: PaymentView; paymentUrl: string }>;
  /**
   * Creates or reuses a SePay virtual-account checkout. Unlike the VNPAY flow there is no
   * redirect URL: the provider issues an account number the customer transfers to, so the
   * caller must follow up with `attachVirtualAccount` when `needsProviderAccount` is true.
   */
  createOrReuseVirtualAccountCheckout(input: {
    userId: string;
    bookingId: string;
    key: string;
    txnRef: string;
    orderCode: string;
  }): Promise<{ payment: PaymentView; needsProviderAccount: boolean }>;
  attachVirtualAccount(input: {
    paymentId: string;
    orderCode: string;
    accountNumber: string;
    bank: string;
    holder: string;
  }): Promise<PaymentView>;
  findByTxnRef(txnRef: string): Promise<PaymentView | null>;
  findByBookingId(bookingId: string): Promise<PaymentView[]>;
  processCallback(
    data: ProcessPaymentCallbackData,
    ticketCodeGenerator: (bookingCode: string, index: number) => string,
  ): Promise<PaymentCallbackResult>;
  /** Takes the reconciliation lease so the caller may close or resolve this payment. */
  claimReconciliationLease(data: {
    paymentId: string;
    leaseToken: string;
  }): Promise<boolean>;
  /**
   * Concludes that a checkout was never paid and returns its seats to inventory,
   * marking the payment FAILED and the booking EXPIRED, all under the showtime lock.
   *
   * Callers supply the evidence so the audit trail stays truthful: the worker passes
   * the gateway's confirmed "no transaction" code; an audited manual closure passes
   * `source: "MANUAL"` because the gateway was never reachable at all.
   *
   * Guarded so it can never destroy a real payment: it only acts while the payment is
   * still PENDING, holds this exact lease, and the booking is still unresolved. If a
   * late IPN already confirmed the booking, nothing happens. If money is present, a
   * refund obligation is recorded instead.
   */
  closeAbandonedPayment(data: {
    paymentId: string;
    leaseToken: string;
    evidence?: {
      source: "QUERY" | "MANUAL";
      outcome: string;
      responseCode?: string | undefined;
    };
  }): Promise<{ released: boolean; releasedSeatCount: number }>;
}

/**
 * SePay virtual-account capability, expressed in business terms.
 *
 * Declared here rather than imported from the gateway on purpose. The service orchestrates a
 * transfer checkout — it decides when to open an account, when to trust the provider's answer
 * and when to release seats — and none of that should depend on a class that happens to live
 * in the data-access layer. Depending on the concrete gateway also made the service
 * untestable: exercising "a pending order keeps the seats" required constructing a real HTTP
 * client.
 *
 * The gateway implements this interface, so the wiring is unchanged; only the direction of
 * the dependency is.
 */
export interface SepayGatewayPort {
  /** Whether new transfer checkouts may be opened. */
  isEnabled(): boolean;
  /** Whether the credentials needed to talk to the provider are present. */
  isConfigured(): boolean;
  /** Issues the account the customer pays into, or reports why it could not. */
  createVirtualAccount(input: {
    orderCode: string;
    amount: number;
  }): Promise<
    | { ok: true; account: SepayVirtualAccountDetails }
    | { ok: false; reason: string }
  >;
  /** Asks the provider about an order; absence is reported as UNKNOWN, never as unpaid. */
  queryPayment(data: PaymentQueryRequest): Promise<PaymentQueryResult>;
  /** Verifies the HMAC signature over the raw webhook body. */
  verifyWebhookSignature(input: {
    rawBody: Buffer | string;
    signature: string | undefined;
    timestamp: string | undefined;
    nowSeconds?: number;
  }): boolean;
  /** Interprets a webhook body, or null when it is not an inbound order transfer. */
  parseTransfer(body: SepayWebhookBody): ProcessPaymentCallbackData | null;
}

/** The account details a customer needs in order to pay. */
export interface SepayVirtualAccountDetails {
  orderCode: string;
  orderId: string;
  virtualAccountNumber: string;
  virtualAccountHolder: string;
  bankName: string;
  /** ISO timestamp after which the account is no longer payable. */
  expiresAt: string | null;
  amount: number;
}

/** Shape of the transfer notification the provider posts to our webhook. */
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

/** SePay rejects order codes longer than this. */
export const SEPAY_ORDER_CODE_MAX_LENGTH = 15;
