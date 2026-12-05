import { prisma } from "../prisma/client.js";
import { releaseOwnedSeats, withShowtimeLock } from "./booking-transaction.js";
import type { BookingTransaction } from "./booking-transaction.js";

// Caller holds the showtime lock. Pending provider results retain ownership,
// including after protectUntil. The reconciliation worker resolves those rows.
export async function expireInShowtime(
  tx: BookingTransaction,
  showtimeId: string,
  now = new Date(),
): Promise<void> {
  const due = await tx.booking.findMany({
    where: {
      showtimeId,
      status: "PENDING",
      expiresAt: { lte: now },
      payments: { none: { status: "PENDING" } },
    },
    select: { id: true, reservationId: true },
  });
  for (const booking of due) {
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
  const orphaned = await tx.reservation.findMany({
    where: {
      showtimeId,
      status: "ACTIVE",
      startBy: { lte: now },
      booking: null,
    },
    select: { id: true },
  });
  const ids = orphaned.map((item) => item.id);
  if (ids.length) {
    await tx.showtimeSeat.updateMany({
      where: {
        reservationId: { in: ids },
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
      where: { id: { in: ids }, status: "ACTIVE" },
      data: { status: "EXPIRED" },
    });
  }
}

export async function expireStaleBookings(
  scope: { bookingId?: string; userId?: string; showtimeId?: string } = {},
): Promise<void> {
  const rows = await prisma.reservation.findMany({
    where: {
      status: "ACTIVE",
      startBy: { lte: new Date() },
      OR: [
        { booking: null },
        {
          booking: {
            status: "PENDING",
            payments: { none: { status: "PENDING" } },
          },
        },
      ],
      ...(scope.userId ? { userId: scope.userId } : {}),
      ...(scope.showtimeId ? { showtimeId: scope.showtimeId } : {}),
      ...(scope.bookingId ? { booking: { id: scope.bookingId } } : {}),
    },
    select: { showtimeId: true },
    distinct: ["showtimeId"],
    take: 100,
    orderBy: { startBy: "asc" },
  });
  for (const row of rows)
    await withShowtimeLock(row.showtimeId, (tx) =>
      expireInShowtime(tx, row.showtimeId),
    );
}
