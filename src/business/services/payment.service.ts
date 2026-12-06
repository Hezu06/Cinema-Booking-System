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
import { randomUUID } from "node:crypto";
import {
  SEPAY_ORDER_CODE_MAX_LENGTH,
  type SepayGateway,
  type SepayWebhookBody,
} from "../../data-access/gateways/sepay.gateway.js";

export class PaymentService {
  // Keep constructor compatibility for existing container overrides. Automatic
  // confirmation email is delivered exclusively by the transactional outbox.
  constructor(
    private readonly paymentRepository: PaymentRepository,
    private readonly paymentGateway: PaymentGateway,
    private readonly sepayGateway: SepayGateway,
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

  /**
   * Creates a SePay virtual-account payment and returns the account the customer must
   * transfer to.
   *
   * Two phases by necessity: the payment row is created inside the showtime lock, then
   * the provider call runs *outside* it. Holding a database lock across an external HTTP
   * request would stall every other booking for that showtime, and a slow provider would
   * become a stalled checkout for everyone.
   *
   * A provider failure (not configured, network, 5xx) is surfaced as a service error so
   * the customer is told to retry, instead of being shown a blank payment page.
   */
  async createSepayVirtualAccount(
    userId: string,
    bookingId: string,
    idempotencyKey: string | undefined,
  ): Promise<{ payment: PaymentView }> {
    if (!idempotencyKey || !/^[A-Za-z0-9_-]{8,100}$/.test(idempotencyKey))
      throw new BadRequestError("Cần Idempotency-Key từ 8 đến 100 ký tự");
    if (!this.sepayGateway.isConfigured())
      throw new ServiceUnavailableError("SePay chưa được cấu hình");

    // Provider-facing code: unique per attempt and within SePay's 15-character limit.
    const orderCode = `CBS${Date.now().toString(36).toUpperCase().slice(-9)}${String(
      Math.floor(Math.random() * 100),
    ).padStart(2, "0")}`.slice(0, SEPAY_ORDER_CODE_MAX_LENGTH);

    const { payment, needsProviderAccount } =
      await this.paymentRepository.createOrReuseVirtualAccountCheckout({
        userId,
        bookingId,
        key: idempotencyKey,
        txnRef: `PAY${randomUUID().replaceAll("-", "").toUpperCase()}`,
        orderCode,
      });

    if (!needsProviderAccount) return { payment };

    const created = await this.sepayGateway.createVirtualAccount({
      orderCode: payment.virtualAccount?.orderCode ?? orderCode,
      amount: payment.amount,
    });

    if (!created.ok)
      throw new ServiceUnavailableError(
        `Không tạo được tài khoản thanh toán SePay (${created.reason}). Vui lòng thử lại.`,
      );

    const updated = await this.paymentRepository.attachVirtualAccount({
      paymentId: payment.id,
      orderCode: created.account.orderCode,
      accountNumber: created.account.virtualAccountNumber,
      bank: created.account.bankName,
      holder: created.account.virtualAccountHolder,
    });

    return { payment: updated };
  }

  /**
   * Verifies a SePay webhook signature.
   *
   * Exposed through the service so the controller does not need the concrete gateway:
   * the route must reject unauthenticated calls before any domain logic runs.
   */
  verifySepayWebhook(input: {
    rawBody: Buffer;
    signature: string | undefined;
    timestamp: string | undefined;
  }): boolean {
    return this.sepayGateway.verifyWebhookSignature(input);
  }

  /**
   * Handles an authenticated SePay webhook.
   *
   * Returns whether this was an order payment we recognised. The route answers 200 either
   * way: SePay retries on non-200, so a transfer unrelated to our orders must not trigger
   * an endless retry loop.
   */
  async handleSepayTransfer(body: SepayWebhookBody): Promise<{
    handled: boolean;
    message: string;
  }> {
    const transfer = this.sepayGateway.parseTransfer(body);
    if (!transfer) return { handled: false, message: "Not an incoming transfer" };

    const result = await this.paymentRepository.processCallback(
      { ...transfer, source: "IPN" },
      (code, index) => `${code}-${index + 1}`,
    );

    return { handled: result.rspCode === "00", message: result.message };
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
