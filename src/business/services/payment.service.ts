import type {
  PaymentCallbackResult,
  PaymentGateway,
  PaymentRepository,
} from "../interfaces/payment.interface.js";
import type { BookingRepository } from "../interfaces/booking.interface.js";
import type { EmailService } from "../interfaces/email.interface.js";
import type { PaymentView } from "../models/payment.model.js";
import {
  ForbiddenError,
  NotFoundError,
  ServiceUnavailableError,
  BadRequestError,
} from "../../shared/errors/index.js";
import { parseVnpayDate } from "../utils/vnpay-date.util.js";

export class PaymentService {
  // Keep constructor compatibility for existing container overrides. Automatic
  // confirmation email is delivered exclusively by the transactional outbox.
  constructor(
    private readonly paymentRepository: PaymentRepository,
    private readonly paymentGateway: PaymentGateway,
    _bookingRepository?: BookingRepository,
    _emailService?: EmailService,
  ) {}

  async createVnpayPayment(
    userId: string,
    bookingId: string,
    ipAddress: string,
    bankCode?: string,
    idempotencyKey?: string,
  ): Promise<{ payment: PaymentView; paymentUrl: string }> {
    if (!idempotencyKey || !/^[A-Za-z0-9_-]{8,100}$/.test(idempotencyKey))
      throw new BadRequestError("Cần Idempotency-Key từ 8 đến 100 ký tự");
    if (!this.paymentGateway.isConfigured())
      throw new ServiceUnavailableError("VNPAY chưa được cấu hình");
    return this.paymentRepository.createOrReuseCheckout(
      { userId, bookingId, bankCode, key: idempotencyKey },
      (payment, bookingCode, expiresAt) =>
        this.paymentGateway.createPaymentUrl({
          txnRef: payment.txnRef,
          amount: payment.amount,
          orderInfo: `Thanh toan booking ${bookingCode.replace(/[^a-zA-Z0-9]/g, "")}`,
          ipAddress,
          expireAt: expiresAt,
          createdAt: payment.createdAt,
          bankCode,
        }),
    );
  }
  async getBookingPayments(
    userId: string,
    role: string,
    bookingId: string,
  ): Promise<PaymentView[]> {
    const booking = await this.paymentRepository.findBookingContext(bookingId);
    if (!booking) throw new NotFoundError("Booking không tồn tại");
    if (role !== "ADMIN" && booking.userId !== userId)
      throw new ForbiddenError("Bạn không có quyền thao tác đơn này");
    return this.paymentRepository.findByBookingId(bookingId);
  }
  async handleIpn(
    params: Record<string, string>,
  ): Promise<PaymentCallbackResult> {
    if (!this.paymentGateway.verifyCallback(params))
      return { rspCode: "97", message: "Invalid signature" };
    if (!/^\d+$/.test(params.vnp_Amount ?? ""))
      return { rspCode: "04", message: "Invalid amount" };
    const transactionNo = params.vnp_TransactionNo;
    return this.paymentRepository.processCallback(
      {
        txnRef: params.vnp_TxnRef ?? "",
        amount: Number(params.vnp_Amount) / 100,
        responseCode: params.vnp_ResponseCode ?? "",
        transactionStatus: params.vnp_TransactionStatus ?? "",
        source: "IPN",
        ...(transactionNo && transactionNo !== "0" ? { transactionNo } : {}),
        ...(params.vnp_BankCode ? { bankCode: params.vnp_BankCode } : {}),
        ...(params.vnp_PayDate
          ? { payDate: parseVnpayDate(params.vnp_PayDate) }
          : {}),
      },
      (code, index) => `${code}-${index + 1}`,
    );
  }
  async inspectReturn(
    params: Record<string, string>,
  ): Promise<{
    valid: boolean;
    payment: PaymentView | null;
    responseCode: string;
  }> {
    const valid = this.paymentGateway.verifyCallback(params);
    return {
      valid,
      payment: valid
        ? await this.paymentRepository.findByTxnRef(params.vnp_TxnRef ?? "")
        : null,
      responseCode: valid ? (params.vnp_ResponseCode ?? "") : "97",
    };
  }
}
