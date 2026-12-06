import { ConflictError, NotFoundError } from "../../shared/errors/index.js";
import { prisma } from "../prisma/client.js";
import type {
  BookingFilters,
  BookingRepository,
  CreateBookingData,
  HoldSeatsData,
  HoldSeatsResult,
  ReleaseSeatsData,
} from "../../business/interfaces/booking.interface.js";
import type {
  BookingDetail,
  BookingStatus,
  TicketStatus,
} from "../../business/models/booking.model.js";
import { expireStaleBookings, expireInShowtime } from "./booking-expiration.js";

const bookingInclude = {
  user: {
    select: {
      id: true,
      fullName: true,
      email: true,
      phone: true,
    },
  },
  showtime: {
    include: {
      movie: true,
      room: {
        include: {
          cinema: true,
        },
      },
    },
  },
  bookingSeats: {
    include: {
      showtimeSeat: {
        include: {
          seat: true,
        },
      },
      ticket: true,
    },
  },
  tickets: true,
  payments: {
    include: { refund: true },
    orderBy: { createdAt: "desc" as const },
  },
} as const;

type RawBooking = NonNullable<
  Awaited<
    ReturnType<
      typeof prisma.booking.findFirst<{ include: typeof bookingInclude }>
    >
  >
>;

function mapBookingDetail(raw: RawBooking): BookingDetail {
  return {
    id: raw.id,
    userId: raw.userId,
    showtimeId: raw.showtimeId,
    bookingCode: raw.bookingCode,
    totalAmount: Number(raw.totalAmount),
    status: raw.status as BookingStatus,
    expiresAt: raw.expiresAt,
    reservationId: raw.reservationId,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    user: raw.user,
    showtime: {
      id: raw.showtime.id,
      movieId: raw.showtime.movieId,
      roomId: raw.showtime.roomId,
      startTime: raw.showtime.startTime,
      endTime: raw.showtime.endTime,
      basePrice: Number(raw.showtime.basePrice),
      status: raw.showtime.status,
      movie: {
        id: raw.showtime.movie.id,
        title: raw.showtime.movie.title,
        posterUrl: raw.showtime.movie.posterUrl,
        durationMinutes: raw.showtime.movie.durationMinutes,
        genre: raw.showtime.movie.genre,
      },
      room: {
        id: raw.showtime.room.id,
        name: raw.showtime.room.name,
        type: raw.showtime.room.type,
        cinema: {
          id: raw.showtime.room.cinema.id,
          name: raw.showtime.room.cinema.name,
          address: raw.showtime.room.cinema.address,
          city: raw.showtime.room.cinema.city,
        },
      },
    },
    bookingSeats: raw.bookingSeats.map((bs) => ({
      id: bs.id,
      bookingId: bs.bookingId,
      showtimeSeatId: bs.showtimeSeatId,
      price: Number(bs.price),
      createdAt: bs.createdAt,
      seat: {
        id: bs.showtimeSeat.seat.id,
        roomId: bs.showtimeSeat.seat.roomId,
        rowLabel: bs.showtimeSeat.seat.rowLabel,
        seatNumber: bs.showtimeSeat.seat.seatNumber,
        type: bs.showtimeSeat.seat.type,
      },
      ticket: bs.ticket
        ? {
            id: bs.ticket.id,
            bookingId: bs.ticket.bookingId,
            bookingSeatId: bs.ticket.bookingSeatId,
            ticketCode: bs.ticket.ticketCode,
            qrCode: bs.ticket.qrCode,
            status: bs.ticket.status as TicketStatus,
            createdAt: bs.ticket.createdAt,
            updatedAt: bs.ticket.updatedAt,
          }
        : null,
    })),
    tickets: raw.tickets.map((t) => ({
      id: t.id,
      bookingId: t.bookingId,
      bookingSeatId: t.bookingSeatId,
      ticketCode: t.ticketCode,
      qrCode: t.qrCode,
      status: t.status as TicketStatus,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
    })),
    payments: raw.payments.map((payment) => ({
      id: payment.id,
      txnRef: payment.txnRef,
      amount: Number(payment.amount),
      method: payment.method,
      status: payment.status,
      reviewRequired: payment.reviewRequired,
      transactionNo: payment.transactionNo,
      createdAt: payment.createdAt,
      updatedAt: payment.updatedAt,
      // The checkout screen needs the account details to render the transfer panel, and
      // the booking list needs them to offer "resume payment" on a pending order.
      virtualAccount:
        payment.method === "SEPAY"
          ? {
              orderCode: payment.sepayOrderCode,
              accountNumber: payment.virtualAccountNumber,
              bank: payment.virtualAccountBank,
              holder: payment.virtualAccountHolder,
            }
          : null,
      refund: payment.refund
        ? {
            id: payment.refund.id,
            refundCode: payment.refund.refundCode,
            amount: Number(payment.refund.amount),
            reason: payment.refund.reason,
            status: payment.refund.status,
            completedAt: payment.refund.completedAt,
          }
        : null,
    })),
  };
}

import {
  withShowtimeLock,
  releaseOwnedSeats,
  recordRefundObligation,
} from "./booking-transaction.js";
import type { BookingTransaction } from "./booking-transaction.js";

async function resolveSeats(
  tx: BookingTransaction,
  showtimeId: string,
  ids: string[],
) {
  const seats = await tx.showtimeSeat.findMany({
    where: { showtimeId, OR: [{ id: { in: ids } }, { seatId: { in: ids } }] },
    include: { seat: true },
  });
  if (
    !ids.length ||
    ids.length > 8 ||
    new Set(ids).size !== ids.length ||
    seats.length !== ids.length ||
    seats.some((s) => !s.seat.active)
  ) {
    throw new ConflictError("Danh sách ghế không hợp lệ");
  }
  return seats;
}

export class PrismaBookingRepository implements BookingRepository {
  async holdSeats(
    data: HoldSeatsData,
    expiresAt: Date,
  ): Promise<HoldSeatsResult> {
    return withShowtimeLock(data.showtimeId, async (tx) => {
      const showtime = await tx.showtime.findUnique({
        where: { id: data.showtimeId },
      });
      if (!showtime) throw new NotFoundError("Suất chiếu không tồn tại");
      if (showtime.status !== "SCHEDULED" || showtime.startTime <= new Date())
        throw new ConflictError("Suất chiếu không mở đặt vé");
      await expireInShowtime(tx, data.showtimeId);
      const seats = await resolveSeats(
        tx,
        data.showtimeId,
        data.showtimeSeatIds,
      );
      const previous = await tx.reservation.findMany({
        where: {
          userId: data.userId,
          showtimeId: data.showtimeId,
          status: "ACTIVE",
        },
        include: { booking: true },
      });
      // A checkout owns an immutable seat set. Returning to selection must cancel
      // that booking explicitly before another hold can replace it.
      if (previous.some((r) => r.booking?.status === "PENDING"))
        throw new ConflictError("Hãy hủy đơn đang chờ trước khi chọn lại ghế");
      if (
        seats.some(
          (s) =>
            s.status !== "AVAILABLE" &&
            !(
              s.status === "HELD" &&
              s.heldByUserId === data.userId &&
              !s.ownerBookingId
            ),
        )
      ) {
        throw new ConflictError("Ghế đang được giữ hoặc đã được đặt");
      }
      const previousIds = previous.map((r) => r.id);
      await tx.showtimeSeat.updateMany({
        where: {
          reservationId: { in: previousIds },
          status: "HELD",
          ownerBookingId: null,
        },
        data: {
          status: "AVAILABLE",
          reservationId: null,
          heldByUserId: null,
          holdExpiresAt: null,
        },
      });
      await tx.reservation.updateMany({
        where: { id: { in: previousIds } },
        data: { status: "RELEASED" },
      });
      const startBy = new Date(
        Math.min(expiresAt.getTime(), showtime.startTime.getTime()),
      );
      const reservation = await tx.reservation.create({
        data: { userId: data.userId, showtimeId: data.showtimeId, startBy },
      });
      const updated = await tx.showtimeSeat.updateMany({
        where: { id: { in: seats.map((s) => s.id) }, status: "AVAILABLE" },
        data: {
          status: "HELD",
          reservationId: reservation.id,
          heldByUserId: data.userId,
          holdExpiresAt: startBy,
        },
      });
      if (updated.count !== seats.length)
        throw new ConflictError("Ghế vừa được giữ bởi khách khác");
      return {
        reservationId: reservation.id,
        showtimeId: data.showtimeId,
        heldSeatIds: seats.map((s) => s.id),
        holdExpiresAt: startBy,
        expiresInSeconds: Math.max(
          0,
          Math.floor((startBy.getTime() - Date.now()) / 1000),
        ),
      };
    });
  }

  async createWithSeats(
    data: CreateBookingData,
    bookingCode: string,
  ): Promise<BookingDetail> {
    const raw = await withShowtimeLock(data.showtimeId, async (tx) => {
      const reservation = await tx.reservation.findUnique({
        where: { id: data.reservationId },
        include: { booking: { include: bookingInclude } },
      });
      if (
        !reservation ||
        reservation.userId !== data.userId ||
        reservation.showtimeId !== data.showtimeId
      )
        throw new ConflictError("Lượt giữ ghế không hợp lệ");
      const seats = await resolveSeats(
        tx,
        data.showtimeId,
        data.showtimeSeatIds,
      );
      if (reservation.booking) {
        const existing = reservation.booking;
        const same =
          existing.bookingSeats.length === seats.length &&
          existing.bookingSeats.every((s) =>
            seats.some((x) => x.id === s.showtimeSeatId),
          );
        if (!same)
          throw new ConflictError("Lượt giữ ghế đã gắn với một đơn khác");
        return existing;
      }
      const now = new Date();
      const showtime = await tx.showtime.findUniqueOrThrow({
        where: { id: data.showtimeId },
      });
      if (
        showtime.status !== "SCHEDULED" ||
        showtime.startTime <= now ||
        reservation.status !== "ACTIVE" ||
        reservation.startBy <= now ||
        seats.some(
          (s) => s.status !== "HELD" || s.reservationId !== reservation.id,
        )
      )
        throw new ConflictError(
          "Thời gian giữ ghế đã hết hoặc ghế không còn thuộc lượt giữ này",
        );
      const booking = await tx.booking.create({
        data: {
          userId: data.userId,
          showtimeId: data.showtimeId,
          reservationId: reservation.id,
          bookingCode,
          totalAmount: seats.reduce((sum, s) => sum + Number(s.price), 0),
          expiresAt: reservation.startBy,
          bookingSeats: {
            create: seats.map((s) => ({
              showtimeSeatId: s.id,
              price: s.price,
            })),
          },
        },
      });
      await tx.showtimeSeat.updateMany({
        where: { reservationId: reservation.id, status: "HELD" },
        data: { ownerBookingId: booking.id },
      });
      return tx.booking.findUniqueOrThrow({
        where: { id: booking.id },
        include: bookingInclude,
      });
    });
    return mapBookingDetail(raw);
  }

  async releaseSeats(data: ReleaseSeatsData): Promise<number> {
    return withShowtimeLock(data.showtimeId, async (tx) => {
      const reservation = await tx.reservation.findUnique({
        where: { id: data.reservationId },
        include: { booking: { include: { payments: true } } },
      });
      if (
        !reservation ||
        reservation.userId !== data.userId ||
        reservation.showtimeId !== data.showtimeId ||
        reservation.status !== "ACTIVE"
      )
        return 0;
      if (reservation.booking?.payments.some((p) => p.status === "PENDING"))
        throw new ConflictError(
          "Thanh toán đang được xác minh, chưa thể giải phóng ghế",
        );
      if (reservation.booking && reservation.booking.status !== "PENDING")
        return 0;
      // Releasing any part ends this whole reservation, matching checkout's fixed seat set.
      if (reservation.booking)
        await tx.booking.update({
          where: { id: reservation.booking.id },
          data: { status: "CANCELLED" },
        });
      const result = await tx.showtimeSeat.updateMany({
        where: { reservationId: reservation.id, status: "HELD" },
        data: {
          status: "AVAILABLE",
          reservationId: null,
          ownerBookingId: null,
          heldByUserId: null,
          holdExpiresAt: null,
        },
      });
      await tx.reservation.update({
        where: { id: reservation.id },
        data: { status: "RELEASED" },
      });
      return result.count;
    });
  }

  async findById(id: string): Promise<BookingDetail | null> {
    await expireStaleBookings({ bookingId: id });
    const raw = await prisma.booking.findUnique({
      where: { id },
      include: bookingInclude,
    });
    return raw ? mapBookingDetail(raw) : null;
  }

  async findByCode(bookingCode: string): Promise<BookingDetail | null> {
    const row = await prisma.booking.findUnique({ where: { bookingCode } });
    return row ? this.findById(row.id) : null;
  }

  async findAll(filters: BookingFilters = {}): Promise<BookingDetail[]> {
    await expireStaleBookings(filters.userId ? { userId: filters.userId } : {});
    const list = await prisma.booking.findMany({
      where: {
        ...(filters.userId ? { userId: filters.userId } : {}),
        ...(filters.showtimeId ? { showtimeId: filters.showtimeId } : {}),
        ...(filters.status ? { status: filters.status } : {}),
        ...(filters.bookingCode ? { bookingCode: filters.bookingCode } : {}),
      },
      include: bookingInclude,
      orderBy: { createdAt: "desc" },
    });
    return list.map(mapBookingDetail);
  }

  async cancel(id: string, reason?: string): Promise<BookingDetail | null> {
    const context = await prisma.booking.findUnique({
      where: { id },
      select: { showtimeId: true },
    });
    if (!context) return null;
    const raw = await withShowtimeLock(context.showtimeId, async (tx) => {
      const booking = await tx.booking.findUniqueOrThrow({
        where: { id },
        include: bookingInclude,
      });
      if (booking.status === "CANCELLED" || booking.status === "EXPIRED")
        return booking;
      if (booking.payments.some((p) => p.status === "PENDING"))
        throw new ConflictError(
          "Thanh toán đang được xác minh, chưa thể hủy đơn",
        );
      const now = new Date();
      if (now >= booking.showtime.startTime)
        throw new ConflictError("Suất chiếu đã bắt đầu");
      if (
        booking.status === "CONFIRMED" &&
        (now.getTime() >
          booking.showtime.startTime.getTime() - 2 * 60 * 60 * 1000 ||
          booking.tickets.some((t) => t.status === "USED"))
      ) {
        throw new ConflictError(
          "Chỉ được hủy vé chưa sử dụng trước giờ chiếu ít nhất 120 phút",
        );
      }
      await tx.booking.update({ where: { id }, data: { status: "CANCELLED" } });
      await tx.ticket.updateMany({
        where: { bookingId: id },
        data: { status: "CANCELLED" },
      });
      for (const payment of booking.payments.filter(
        (p) => p.status === "SUCCESS",
      ))
        await recordRefundObligation(
          tx,
          payment.id,
          reason?.trim() || "Customer cancelled booking",
        );
      await releaseOwnedSeats(tx, id);
      if (booking.reservationId)
        await tx.reservation.update({
          where: { id: booking.reservationId },
          data: { status: "RELEASED" },
        });
      return tx.booking.findUniqueOrThrow({
        where: { id },
        include: bookingInclude,
      });
    });
    return mapBookingDetail(raw);
  }
}

export const bookingRepository = new PrismaBookingRepository();
