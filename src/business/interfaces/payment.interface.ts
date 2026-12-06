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
  | "VNPAY_INVALID_SIGNATURE";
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
    };
export interface PaymentGateway {
  isConfigured(): boolean;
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
  findByTxnRef(txnRef: string): Promise<PaymentView | null>;
  findByBookingId(bookingId: string): Promise<PaymentView[]>;
  processCallback(
    data: ProcessPaymentCallbackData,
    ticketCodeGenerator: (bookingCode: string, index: number) => string,
  ): Promise<PaymentCallbackResult>;
}
