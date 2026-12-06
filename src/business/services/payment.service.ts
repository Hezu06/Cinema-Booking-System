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
  // Automatic confirmation email is delivered exclusively by the transactional outbox.
  constructor(
    private readonly paymentRepository: PaymentRepository,
    private readonly paymentGateway: PaymentGateway,
    private readonly sepayGateway: SepayGateway,
    /**
     * Optional so existing container overrides and tests keep working. Cancelling a
     * checkout needs it to read the booking before asking the provider; without it that
     * operation reports itself as unavailable rather than guessing.
     */
    private readonly bookingRepository?: BookingRepository,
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
    /**
     * The route can be switched off without being removed.
     *
     * VNPAY stays fully implemented (the IPN endpoint still accepts confirmed payments, and
     * existing bookings keep their history), but no *new* checkout may be opened while the
     * provider is unsound. Refusing here — rather than hiding the button only — means an old
     * client cannot create a payment route the current build does not service.
     */
    if (!this.paymentGateway.isEnabled())
      throw new ServiceUnavailableError(
        "Thanh toán VNPAY tạm thời không khả dụng. Vui lòng chọn chuyển khoản.",
      );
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
  /**
   * Which payment routes are currently offered.
   *
   * The checkout screen needs this to avoid presenting an option that will be refused: an
   * operator can switch a provider off, and a customer must not be able to select it and
   * then hit a 503. A route counts as available only when it is enabled *and* configured —
   * the first is a decision, the second is whether the credentials are present.
   */
  getAvailableChannels(): { sepay: boolean; vnpay: boolean } {
    const usable = (gateway: { isEnabled(): boolean; isConfigured(): boolean }) => {
      try {
        return gateway.isEnabled() && gateway.isConfigured();
      } catch {
        return false;
      }
    };
    return {
      sepay: usable(this.sepayGateway),
      vnpay: usable(this.paymentGateway),
    };
  }

  async createSepayVirtualAccount(
    userId: string,
    bookingId: string,
    idempotencyKey: string | undefined,
  ): Promise<{ payment: PaymentView }> {
    if (!idempotencyKey || !/^[A-Za-z0-9_-]{8,100}$/.test(idempotencyKey))
      throw new BadRequestError("Cần Idempotency-Key từ 8 đến 100 ký tự");
    if (!this.sepayGateway.isEnabled())
      throw new ServiceUnavailableError(
        "Thanh toán chuyển khoản tạm thời không khả dụng. Vui lòng thử lại sau.",
      );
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

  /**
   * Cancels a SePay checkout the customer walked away from, releasing the seats.
   *
   * Asks the provider *first* rather than trusting the local state. "The customer pressed
   * back" is not evidence that no money moved: they may have transferred before returning,
   * and the webhook may still be in flight. Closing on that assumption would refund a
   * paying customer instead of giving them their ticket.
   *
   * Outcomes:
   *   PAID            the transfer is confirmed — confirm the booking, never release.
   *   UNKNOWN         we could not reach SePay — keep the checkout and its seats, because
   *                   releasing on an unanswered question is the failure mode that loses
   *                   customers' money.
   *   NOT_PAID        the provider answered that nothing arrived — safe to close.
   *
   * The caller receives which of the three happened so the UI can say something true
   * instead of a generic error.
   */
  async cancelSepayCheckout(
    userId: string,
    bookingId: string,
  ): Promise<{
    outcome: "CANCELLED" | "ALREADY_PAID" | "UNVERIFIABLE";
    releasedSeatCount: number;
    message: string;
  }> {
    if (!this.bookingRepository)
      throw new ServiceUnavailableError("Không thể huỷ đơn lúc này");
    const booking = await this.bookingRepository.findById(bookingId);
    if (!booking) throw new NotFoundError("Không tìm thấy đơn đặt vé");
    if (booking.userId !== userId)
      throw new ForbiddenError("Bạn không có quyền thao tác trên đơn hàng này");

    const pending = booking.payments?.find((payment) => payment.status === "PENDING");
    // Nothing to cancel: the booking already reached a conclusion.
    if (!pending)
      return {
        outcome: booking.status === "CONFIRMED" ? "ALREADY_PAID" : "CANCELLED",
        releasedSeatCount: 0,
        message:
          booking.status === "CONFIRMED"
            ? "Đơn đã được thanh toán"
            : "Đơn không còn chờ thanh toán",
      };

    if (pending.method !== "SEPAY")
      throw new BadRequestError(
        "Chỉ hủy được lượt thanh toán chuyển khoản. Với VNPAY, hãy hoàn tất hoặc chờ hết hạn.",
      );

    // The provider only knows the 15-character order code, not our internal reference.
    const orderCode = pending.virtualAccount?.orderCode;
    if (!orderCode)
      throw new BadRequestError("Đơn chưa có mã thanh toán để đối soát");

    const probe = await this.sepayGateway.queryPayment({
      txnRef: orderCode,
      amount: pending.amount,
      createdAt: new Date(pending.createdAt),
    });

    if (probe.outcome === "SUCCESS") {
      // Money already moved: confirm rather than cancel, so the customer keeps their seat.
      await this.paymentRepository.processCallback(
        { ...probe.data, source: "QUERY" },
        (code, index) => `${code}-${index + 1}`,
      );
      return {
        outcome: "ALREADY_PAID",
        releasedSeatCount: 0,
        message: "Đã nhận được thanh toán — vé của bạn đã được xác nhận",
      };
    }

    /**
     * Decide what counts as "we could not learn the answer".
     *
     * SePay's `SEPAY_ORDER_PENDING` is not uncertainty: the provider found the order and
     * reports it as awaiting transfer, which is a definitive "not paid yet". Treating it
     * as unverifiable would block the customer from ever cancelling their own untouched
     * checkout — they would wait out the timer with no way forward.
     *
     * What genuinely stays uncertain is anything where the provider did not answer:
     * timeouts, network errors, 401s and orders missing from the list. Those keep the seats.
     */
    const unverifiable =
      probe.outcome === "UNKNOWN" &&
      probe.errorCode !== "SEPAY_ORDER_PENDING";

    if (unverifiable) {
      return {
        outcome: "UNVERIFIABLE",
        releasedSeatCount: 0,
        message:
          "Chưa xác minh được thanh toán. Hệ thống giữ ghế để tránh huỷ nhầm giao dịch đã chuyển tiền.",
      };
    }

    // Provider answered that nothing was paid (order pending, cancelled or expired).
    const leaseToken = `customer-cancel-${pending.id}`;
    /**
     * Claim the lease first. `closeAbandonedPayment` only acts for the current lease holder,
     * because on the worker path that guard is what fences a stale process from acting on a
     * row someone else already resolved. A customer cancellation has to take the lease for
     * the same reason: it is just another actor making a decision about this row.
     */
    const claimed = await this.paymentRepository.claimReconciliationLease({
      paymentId: pending.id,
      leaseToken,
    });
    if (!claimed)
      return {
        outcome: "UNVERIFIABLE",
        releasedSeatCount: 0,
        message:
          "Đơn đang được hệ thống đối soát. Vui lòng thử lại sau ít giây.",
      };

    const closed = await this.paymentRepository.closeAbandonedPayment({
      paymentId: pending.id,
      leaseToken,
      evidence: {
        source: "MANUAL",
        outcome: "CLOSED_BY_CUSTOMER",
        responseCode: "CUSTOMER_BACK_NAVIGATION",
      },
    });

    if (!closed.released) {
      // The provider said "not paid" but the row moved underneath us (a webhook confirmed
      // it, say). Report the truth instead of claiming a cancellation that did not happen.
      const current = await this.bookingRepository.findById(bookingId);
      return {
        outcome: current?.status === "CONFIRMED" ? "ALREADY_PAID" : "UNVERIFIABLE",
        releasedSeatCount: 0,
        message:
          current?.status === "CONFIRMED"
            ? "Đã nhận được thanh toán — vé của bạn đã được xác nhận"
            : "Chưa huỷ được đơn. Vui lòng thử lại.",
      };
    }

    return {
      outcome: "CANCELLED",
      releasedSeatCount: closed.releasedSeatCount,
      message: "Đã huỷ đơn và giải phóng ghế",
    };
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
