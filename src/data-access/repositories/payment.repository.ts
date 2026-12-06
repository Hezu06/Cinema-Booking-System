import { createHash, randomUUID } from "node:crypto";
import { prisma } from "../prisma/client.js";
import type {
  CheckoutData,
  PaymentBookingContext,
  PaymentCallbackResult,
  PaymentRepository,
  ProcessPaymentCallbackData,
} from "../../business/interfaces/payment.interface.js";
import type { PaymentView } from "../../business/models/payment.model.js";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../shared/errors/index.js";
import {
  releaseOwnedSeats,
  recordRefundObligation,
  withShowtimeLock,
} from "./booking-transaction.js";
import { expireStaleBookings } from "./booking-expiration.js";

const paymentInclude = { refund: true } as const;

/**
 * VNPAY QueryDR code for "no transaction exists for this reference". Kept local so the
 * repository does not depend on the gateway module (they sit on opposite sides of the
 * data-access boundary); the value is asserted in the gateway's unit tests.
 */
const TRANSACTION_NOT_FOUND_RESPONSE_CODE = "91";
type RawPayment = NonNullable<
  Awaited<
    ReturnType<
      typeof prisma.payment.findFirst<{ include: typeof paymentInclude }>
    >
  >
>;
function mapPayment(raw: RawPayment): PaymentView {
  // Explicitly project public fields. checkoutUrl, lease data and internal query
  // metadata must never leak through payment listing endpoints.
  return {
    id: raw.id,
    bookingId: raw.bookingId,
    txnRef: raw.txnRef,
    amount: Number(raw.amount),
    method: raw.method,
    status: raw.status,
    transactionNo: raw.transactionNo,
    bankCode: raw.bankCode,
    responseCode: raw.responseCode,
    transactionStatus: raw.transactionStatus,
    payDate: raw.payDate,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    // Only expose VA details for SePay rows; VNPAY payments have none.
    virtualAccount:
      raw.method === "SEPAY"
        ? {
            orderCode: raw.sepayOrderCode,
            accountNumber: raw.virtualAccountNumber,
            bank: raw.virtualAccountBank,
            holder: raw.virtualAccountHolder,
          }
        : null,
    refund: raw.refund
      ? { ...raw.refund, amount: Number(raw.refund.amount) }
      : null,
  };
}

export class PrismaPaymentRepository implements PaymentRepository {
  async findBookingContext(
    bookingId: string,
  ): Promise<PaymentBookingContext | null> {
    await expireStaleBookings({ bookingId });
    const row = await prisma.booking.findUnique({ where: { id: bookingId } });
    return row
      ? {
          id: row.id,
          userId: row.userId,
          bookingCode: row.bookingCode,
          totalAmount: Number(row.totalAmount),
          status: row.status,
          expiresAt: row.expiresAt,
        }
      : null;
  }

  /**
   * Creates (or reuses) a SePay virtual-account payment for a booking.
   *
   * Mirrors `createOrReuseCheckout`, but the provider needs its own 15-character order
   * code, so the caller supplies both the internal `txnRef` and the provider-facing
   * `orderCode`. The VA details are written back once SePay has issued them.
   *
   * Validity checks run under the showtime lock so a booking cannot be paid twice or
   * lose its seats while the account is being created.
   */
  async createOrReuseVirtualAccountCheckout(input: {
    userId: string;
    bookingId: string;
    key: string;
    txnRef: string;
    orderCode: string;
  }): Promise<{
    payment: PaymentView;
    needsProviderAccount: boolean;
  }> {
    const context = await prisma.booking.findUnique({
      where: { id: input.bookingId },
      select: { showtimeId: true },
    });
    if (!context) throw new NotFoundError("Booking không tồn tại");

    return withShowtimeLock(context.showtimeId, async (tx) => {
      const booking = await tx.booking.findUniqueOrThrow({
        where: { id: input.bookingId },
        include: { bookingSeats: true, showtime: true },
      });
      if (booking.userId !== input.userId)
        throw new ForbiddenError("Bạn không có quyền thanh toán đơn này");

      // Replay of the same idempotency key: return what already exists.
      const previous = await tx.checkoutKey.findUnique({
        where: { bookingId_key: { bookingId: booking.id, key: input.key } },
        include: { payment: { include: paymentInclude } },
      });
      if (previous)
        return {
          payment: mapPayment(previous.payment),
          needsProviderAccount: !previous.payment.virtualAccountNumber,
        };

      const now = new Date();
      if (
        booking.status !== "PENDING" ||
        !booking.expiresAt ||
        booking.expiresAt <= now ||
        booking.showtime.startTime <= now ||
        booking.showtime.status !== "SCHEDULED"
      )
        throw new ConflictError("Đơn không còn trong thời gian bắt đầu thanh toán");

      const owned = await tx.showtimeSeat.count({
        where: {
          ownerBookingId: booking.id,
          reservationId: booking.reservationId,
          status: "HELD",
          holdExpiresAt: { gt: now },
        },
      });
      if (!booking.reservationId || !owned || owned !== booking.bookingSeats.length)
        throw new ConflictError("Đơn không còn giữ đủ ghế");

      /**
       * Reuse only an attempt that belongs to this provider.
       *
       * A booking may already have a PENDING VNPAY payment — the customer started down the
       * card route, came back, and chose transfer instead. Reusing that row would attach a
       * virtual account to a VNPAY payment: `mapPayment` then reports `virtualAccount: null`
       * (correct for VNPAY), so the transfer panel renders with nothing to pay into, while
       * the provider sees a SePay order pointing at a VNPAY payment. The customer ends up
       * unable to complete either route.
       *
       * A pending payment from the other provider is closed first, so this booking has
       * exactly one live attempt at a time.
       */
      const pendingFromOtherProvider = await tx.payment.findFirst({
        where: {
          bookingId: booking.id,
          status: "PENDING",
          method: { not: "SEPAY" },
        },
      });
      if (pendingFromOtherProvider)
        await tx.payment.update({
          where: { id: pendingFromOtherProvider.id },
          data: {
            status: "FAILED",
            leaseToken: null,
            leaseUntil: null,
            nextCheckAt: null,
            reviewRequired: false,
          },
        });

      const existing = await tx.payment.findFirst({
        where: { bookingId: booking.id, status: "PENDING", method: "SEPAY" },
        include: paymentInclude,
      });
      if (existing) {
        // Another attempt is already pending; reuse it rather than opening a second VA.
        await tx.checkoutKey.create({
          data: {
            bookingId: booking.id,
            key: input.key,
            fingerprint: createHash("sha256")
              .update(JSON.stringify([booking.id, "SEPAY"]))
              .digest("hex"),
            paymentId: existing.id,
          },
        });
        return {
          payment: mapPayment(existing),
          needsProviderAccount: !existing.virtualAccountNumber,
        };
      }

      const protectUntil = new Date(
        Math.min(
          booking.expiresAt.getTime() + 120_000,
          booking.showtime.startTime.getTime(),
        ),
      );

      const payment = await tx.payment.create({
        data: {
          bookingId: booking.id,
          txnRef: input.txnRef,
          sepayOrderCode: input.orderCode,
          amount: booking.totalAmount,
          method: "SEPAY",
          checkoutBank: "SEPAY",
          protectUntil,
          nextCheckAt: protectUntil,
        },
        include: paymentInclude,
      });

      await tx.checkoutKey.create({
        data: {
          bookingId: booking.id,
          key: input.key,
          fingerprint: createHash("sha256")
            .update(JSON.stringify([booking.id, "SEPAY"]))
            .digest("hex"),
          paymentId: payment.id,
        },
      });

      await tx.showtimeSeat.updateMany({
        where: { ownerBookingId: booking.id, status: "HELD" },
        data: { holdExpiresAt: protectUntil },
      });

      await tx.paymentEvent.create({
        data: {
          paymentId: payment.id,
          source: "CHECKOUT",
          outcome: "CREATED",
        },
      });

      return { payment: mapPayment(payment), needsProviderAccount: true };
    });
  }

  /**
   * Stores the virtual account SePay issued for a payment.
   *
   * Kept separate from creation because the provider call must happen outside the
   * database transaction: holding a showtime lock across an external HTTP request would
   * stall every other booking for that showtime.
   */
  async attachVirtualAccount(input: {
    paymentId: string;
    orderCode: string;
    accountNumber: string;
    bank: string;
    holder: string;
  }): Promise<PaymentView> {
    const updated = await prisma.payment.update({
      where: { id: input.paymentId },
      data: {
        sepayOrderCode: input.orderCode,
        virtualAccountNumber: input.accountNumber,
        virtualAccountBank: input.bank,
        virtualAccountHolder: input.holder,
      },
      include: paymentInclude,
    });
    return mapPayment(updated);
  }

  async createOrReuseCheckout(
    data: CheckoutData,
    sign: (
      payment: PaymentView,
      bookingCode: string,
      expiresAt: Date,
    ) => string,
  ) {
    const context = await prisma.booking.findUnique({
      where: { id: data.bookingId },
      select: { showtimeId: true },
    });
    if (!context) throw new NotFoundError("Booking không tồn tại");
    return withShowtimeLock(context.showtimeId, async (tx) => {
      const booking = await tx.booking.findUniqueOrThrow({
        where: { id: data.bookingId },
        include: { bookingSeats: true, showtime: true },
      });
      if (booking.userId !== data.userId)
        throw new ForbiddenError("Bạn không có quyền thanh toán đơn này");
      const bank = data.bankCode ?? "";
      const fingerprint = createHash("sha256")
        .update(JSON.stringify([booking.id, bank]))
        .digest("hex");
      const previous = await tx.checkoutKey.findUnique({
        where: { bookingId_key: { bookingId: booking.id, key: data.key } },
        include: { payment: { include: paymentInclude } },
      });
      if (previous) {
        if (previous.fingerprint !== fingerprint)
          throw new ConflictError(
            "Idempotency-Key đã được dùng với nội dung khác",
          );
        if (!previous.payment.checkoutUrl)
          throw new ConflictError("Không thể phục hồi URL thanh toán cũ");
        return {
          payment: mapPayment(previous.payment),
          paymentUrl: previous.payment.checkoutUrl,
        };
      }
      const now = new Date();
      if (
        booking.status !== "PENDING" ||
        !booking.expiresAt ||
        booking.expiresAt <= now ||
        booking.showtime.startTime <= now ||
        booking.showtime.status !== "SCHEDULED"
      )
        throw new ConflictError(
          "Đơn không còn trong thời gian bắt đầu thanh toán",
        );
      const owned = await tx.showtimeSeat.count({
        where: {
          ownerBookingId: booking.id,
          reservationId: booking.reservationId,
          status: "HELD",
          holdExpiresAt: { gt: now },
        },
      });
      if (
        !booking.reservationId ||
        !owned ||
        owned !== booking.bookingSeats.length
      )
        throw new ConflictError("Đơn không còn giữ đủ ghế");
      /**
       * Same provider-scoping as the SePay path: a pending attempt created for the other
       * provider must not be reused and handed a VNPAY checkout URL. Switching routes is a
       * normal thing for a customer to do, so the previous attempt is closed and a fresh one
       * is created for this provider.
       */
      const pendingTransfer = await tx.payment.findFirst({
        where: {
          bookingId: booking.id,
          status: "PENDING",
          method: "SEPAY",
        },
      });
      if (pendingTransfer)
        await tx.payment.update({
          where: { id: pendingTransfer.id },
          data: {
            status: "FAILED",
            leaseToken: null,
            leaseUntil: null,
            nextCheckAt: null,
            reviewRequired: false,
          },
        });

      let payment = await tx.payment.findFirst({
        where: { bookingId: booking.id, status: "PENDING", method: "VNPAY" },
        include: paymentInclude,
      });
      if (payment && (payment.checkoutBank ?? "") !== bank)
        throw new ConflictError(
          "Đã có lần thanh toán đang chờ với lựa chọn ngân hàng khác",
        );
      if (!payment) {
        const protectUntil = new Date(
          Math.min(
            booking.expiresAt.getTime() + 120_000,
            booking.showtime.startTime.getTime(),
          ),
        );
        payment = await tx.payment.create({
          data: {
            bookingId: booking.id,
            txnRef: `PAY${randomUUID().replaceAll("-", "").toUpperCase()}`,
            amount: booking.totalAmount,
            checkoutBank: bank,
            protectUntil,
            nextCheckAt: protectUntil,
          },
          include: paymentInclude,
        });
        const checkoutUrl = sign(
          mapPayment(payment),
          booking.bookingCode,
          booking.expiresAt,
        );
        payment = await tx.payment.update({
          where: { id: payment.id },
          data: { checkoutUrl },
          include: paymentInclude,
        });
        await tx.showtimeSeat.updateMany({
          where: { ownerBookingId: booking.id, status: "HELD" },
          data: { holdExpiresAt: protectUntil },
        });
        await tx.paymentEvent.create({
          data: {
            paymentId: payment.id,
            source: "CHECKOUT",
            outcome: "CREATED",
          },
        });
      }
      if (!payment.checkoutUrl)
        throw new ConflictError("Lần thanh toán cũ chưa có URL, cần đối soát");
      await tx.checkoutKey.create({
        data: {
          bookingId: booking.id,
          key: data.key,
          fingerprint,
          paymentId: payment.id,
        },
      });
      return { payment: mapPayment(payment), paymentUrl: payment.checkoutUrl };
    });
  }

  async findByTxnRef(txnRef: string) {
    const payment = await prisma.payment.findUnique({
      where: { txnRef },
      include: paymentInclude,
    });
    return payment ? mapPayment(payment) : null;
  }
  async findByBookingId(bookingId: string) {
    return (
      await prisma.payment.findMany({
        where: { bookingId },
        include: paymentInclude,
        orderBy: { createdAt: "desc" },
      })
    ).map(mapPayment);
  }

  async processCallback(
    data: ProcessPaymentCallbackData,
    ticketCodeGenerator: (code: string, index: number) => string,
  ): Promise<PaymentCallbackResult> {
    /**
     * Resolve by internal reference first, then by the provider-facing order code.
     *
     * VNPAY echoes our `txnRef` back, so the first lookup always hits. SePay instead
     * echoes the 15-character `order_code` it was given, which is a different value, so
     * without the fallback every VA webhook would be reported as "Order not found" and
     * the payment would never be confirmed.
     */
    const context =
      (await prisma.payment.findUnique({
        where: { txnRef: data.txnRef },
        select: { booking: { select: { showtimeId: true } }, id: true },
      })) ??
      (await prisma.payment.findUnique({
        where: { sepayOrderCode: data.txnRef },
        select: { booking: { select: { showtimeId: true } }, id: true },
      }));
    if (!context) return { rspCode: "01", message: "Order not found" };
    return withShowtimeLock(context.booking.showtimeId, async (tx) => {
      const payment = await tx.payment.findUniqueOrThrow({
        where: { id: context.id },
        include: {
          ...paymentInclude,
          booking: { include: { bookingSeats: true, showtime: true } },
        },
      });
      if (
        !Number.isFinite(data.amount) ||
        Number(payment.amount) !== data.amount
      )
        return { rspCode: "04", message: "Invalid amount" };
      if (
        data.leaseToken &&
        (payment.leaseToken !== data.leaseToken ||
          !payment.leaseUntil ||
          payment.leaseUntil <= new Date())
      )
        return { rspCode: "02", message: "Stale reconciliation lease" };
      /**
       * Success and failure are read from the provider's own vocabulary.
       *
       * VNPAY reports success as responseCode 00 + transactionStatus 00. SePay has no such
       * status: a completed transfer is simply "money arrived", which the gateway layer
       * normalises to responseCode 00 + transactionStatus "PAID". Checking only for "00"
       * would silently downgrade every SePay payment to "retained for reconciliation" —
       * the money arrives, the booking never confirms.
       */
      const success =
        data.responseCode === "00" &&
        (data.transactionStatus === "00" || data.transactionStatus === "PAID");
      const failure =
        data.transactionStatus === "02" && data.responseCode !== "07";
      if (
        ["SUCCESS", "REFUND_PENDING", "REFUNDED"].includes(payment.status) ||
        (!success && payment.status !== "PENDING")
      ) {
        return {
          rspCode: "02",
          message: "Order already processed",
          payment: mapPayment(payment),
          newlyConfirmed: false,
        };
      }
      await tx.paymentEvent.create({
        data: {
          paymentId: payment.id,
          source: data.source ?? "IPN",
          outcome: success ? "SUCCESS" : failure ? "FINAL_FAILURE" : "UNKNOWN",
          responseCode: data.responseCode,
          transactionStatus: data.transactionStatus,
          transactionNo: data.transactionNo ?? null,
        },
      });
      if (!success && !failure)
        return {
          rspCode: "00",
          message: "Result retained for reconciliation",
          payment: mapPayment(payment),
        };
      const gatewayData = {
        responseCode: data.responseCode,
        transactionStatus: data.transactionStatus,
        ...(data.transactionNo ? { transactionNo: data.transactionNo } : {}),
        ...(data.bankCode ? { bankCode: data.bankCode } : {}),
        ...(data.payDate ? { payDate: data.payDate } : {}),
        leaseToken: null,
        leaseUntil: null,
        nextCheckAt: null,
      };
      const booking = payment.booking;
      let newlyConfirmed = false;
      if (success) {
        await tx.payment.update({
          where: { id: payment.id },
          data: { ...gatewayData, status: "SUCCESS" },
        });
        const count = await tx.showtimeSeat.count({
          where: {
            ownerBookingId: booking.id,
            reservationId: booking.reservationId,
            status: "HELD",
          },
        });
        // Verified success may arrive after the local protection timer. Ownership
        // and booking state decide fulfillment, so a delayed worker cannot steal seats.
        if (
          booking.status === "PENDING" &&
          booking.reservationId &&
          count > 0 &&
          count === booking.bookingSeats.length &&
          booking.showtime.status === "SCHEDULED" &&
          booking.showtime.startTime > new Date()
        ) {
          await tx.booking.update({
            where: { id: booking.id },
            data: { status: "CONFIRMED" },
          });
          await tx.showtimeSeat.updateMany({
            where: {
              ownerBookingId: booking.id,
              status: "HELD",
              reservationId: booking.reservationId,
            },
            data: { status: "BOOKED", heldByUserId: null, holdExpiresAt: null },
          });
          await tx.reservation.update({
            where: { id: booking.reservationId },
            data: { status: "CONSUMED" },
          });
          await tx.ticket.createMany({
            data: booking.bookingSeats.map((seat, index) => {
              const ticketCode = ticketCodeGenerator(
                booking.bookingCode,
                index,
              );
              return {
                bookingId: booking.id,
                bookingSeatId: seat.id,
                ticketCode,
                qrCode: `TICKET:${ticketCode}`,
                status: "VALID" as const,
              };
            }),
          });
          await tx.outboxMessage.create({
            data: {
              dedupeKey: `booking-confirmed:${booking.id}`,
              bookingId: booking.id,
            },
          });
          newlyConfirmed = true;
        } else {
          await recordRefundObligation(
            tx,
            payment.id,
            "Verified payment cannot be fulfilled",
          );
          if (booking.status === "PENDING") {
            await tx.booking.update({
              where: { id: booking.id },
              data: { status: "EXPIRED" },
            });
            await releaseOwnedSeats(tx, booking.id);
            if (booking.reservationId)
              await tx.reservation.update({
                where: { id: booking.reservationId },
                data: { status: "EXPIRED" },
              });
          }
        }
      } else {
        await tx.payment.update({
          where: { id: payment.id },
          data: { ...gatewayData, status: "FAILED" },
        });
        const unresolved = await tx.payment.count({
          where: { bookingId: booking.id, status: "PENDING" },
        });
        if (booking.status === "PENDING" && !unresolved) {
          await tx.booking.update({
            where: { id: booking.id },
            data: {
              status:
                booking.expiresAt && booking.expiresAt > new Date()
                  ? "CANCELLED"
                  : "EXPIRED",
            },
          });
          await releaseOwnedSeats(tx, booking.id);
          if (booking.reservationId)
            await tx.reservation.update({
              where: { id: booking.reservationId },
              data: { status: "RELEASED" },
            });
        }
      }
      const updated = await tx.payment.findUniqueOrThrow({
        where: { id: payment.id },
        include: paymentInclude,
      });
      return {
        rspCode: "00",
        message: newlyConfirmed ? "Confirm success" : "Payment result recorded",
        payment: mapPayment(updated),
        newlyConfirmed,
      };
    });
  }

  /**
   * Takes the reconciliation lease on a payment so the caller may then act on it.
   *
   * `closeAbandonedPayment` requires the actor to hold the lease, which is what fences a
   * stale worker from resolving a row someone else already handled. Interactive
   * cancellations need the same protection, so they lease the row first — unless a worker
   * is already holding it, in which case the caller is told to try again rather than racing.
   */
  async claimReconciliationLease(data: {
    paymentId: string;
    leaseToken: string;
  }): Promise<boolean> {
    const now = new Date();
    const result = await prisma.payment.updateMany({
      where: {
        id: data.paymentId,
        status: "PENDING",
        OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }],
      },
      data: {
        leaseToken: data.leaseToken,
        leaseUntil: new Date(now.getTime() + 60_000),
      },
    });
    return result.count > 0;
  }

  /**
   * Releases a checkout that is known not to be paid, returning its seats.
   *
   * Two callers, two kinds of evidence:
   *  - the reconciliation worker, after the gateway answered "no such transaction"
   *    (code 91) on two consecutive passes;
   *  - an audited manual closure, when the gateway cannot be queried at all.
   *
   * The `evidence` argument keeps those apart in the audit trail: recording code 91 for
   * a manual closure would claim the gateway said something it never said.
   *
   * Safety properties, in order of importance:
   *  1. Only runs while the payment still holds this exact lease and is PENDING. A late
   *     IPN that already confirmed the booking flips it to SUCCESS, so this becomes a
   *     no-op instead of destroying a paid ticket.
   *  2. Seats are released through `releaseOwnedSeats`, which scopes the update to
   *     `ownerBookingId = this booking`, so no other booking's seats are touched.
   *  3. A refund obligation is recorded if the payment somehow already carried money,
   *     so a race can never silently swallow a charge.
   */
  async closeAbandonedPayment(data: {
    paymentId: string;
    leaseToken: string;
    /** Defaults to the worker's gateway-confirmed closure. */
    evidence?: {
      source: "QUERY" | "MANUAL";
      outcome: string;
      responseCode?: string | undefined;
    };
  }): Promise<{ released: boolean; releasedSeatCount: number }> {
    const evidence = data.evidence ?? {
      source: "QUERY" as const,
      outcome: "ABANDONED_CONFIRMED",
      responseCode: TRANSACTION_NOT_FOUND_RESPONSE_CODE,
    };
    const context = await prisma.payment.findUnique({
      where: { id: data.paymentId },
      select: { booking: { select: { showtimeId: true } } },
    });
    if (!context) return { released: false, releasedSeatCount: 0 };

    return withShowtimeLock(context.booking.showtimeId, async (tx) => {
      const payment = await tx.payment.findUnique({
        where: { id: data.paymentId },
        include: { booking: true },
      });
      if (!payment) return { released: false, releasedSeatCount: 0 };

      // A verified payment always wins over our "abandoned" conclusion: if a late IPN
      // confirmed this booking, the status is SUCCESS and we must not touch the seats.
      // Money that somehow reached the payment is recorded as a refund obligation.
      if (payment.status === "SUCCESS" || payment.status === "REFUND_PENDING") {
        await recordRefundObligation(
          tx,
          payment.id,
          "Abandoned checkout closed after money was recorded",
        );
        return { released: false, releasedSeatCount: 0 };
      }

      // Only the lease holder may close the checkout, and only while it is unresolved.
      // The lease token must match exactly: a null token means some other actor cleared
      // it, so this worker no longer owns the decision.
      if (payment.status !== "PENDING" || payment.leaseToken !== data.leaseToken)
        return { released: false, releasedSeatCount: 0 };

      await tx.payment.update({
        where: { id: payment.id },
        data: {
          status: "FAILED",
          responseCode: evidence.responseCode ?? null,
          leaseToken: null,
          leaseUntil: null,
          nextCheckAt: null,
          reviewRequired: false,
        },
      });
      await tx.paymentEvent.create({
        data: {
          paymentId: payment.id,
          source: evidence.source,
          outcome: evidence.outcome,
          responseCode: evidence.responseCode ?? null,
        },
      });

      const booking = payment.booking;
      // A booking that is already paid for must keep its seats regardless of what the
      // stale payment row says. Only an unresolved booking may lose its hold.
      if (booking.status !== "PENDING")
        return { released: false, releasedSeatCount: 0 };

      await tx.booking.update({
        where: { id: booking.id },
        data: {
          status:
            booking.expiresAt && booking.expiresAt > new Date()
              ? "CANCELLED"
              : "EXPIRED",
        },
      });
      const releasedSeatCount = await releaseOwnedSeats(tx, booking.id);
      if (booking.reservationId)
        await tx.reservation.update({
          where: { id: booking.reservationId },
          data: { status: "RELEASED" },
        });

      return { released: true, releasedSeatCount };
    });
  }
}
