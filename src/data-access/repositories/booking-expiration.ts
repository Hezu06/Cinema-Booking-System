import { prisma } from "../prisma/client.js";
import { releaseOwnedSeats, withShowtimeLock } from "./booking-transaction.js";
import type { BookingTransaction } from "./booking-transaction.js";

/**
 * Condition under which a booking must NOT be expired: it has a payment that either
 * still carries money, or is unresolved and still inside its protection window.
 *
 * Two details matter here, and both were found by the regression test rather than by
 * reading the code:
 *
 *  1. `protectUntil: null` must count as protected. In SQL, `NULL > NOW()` evaluates to
 *     NULL, so a bare `protectUntil > now` inside a NOT EXISTS makes a payment with no
 *     deadline look *expired* — releasing seats for an attempt whose status we simply
 *     do not know. Such rows are abnormal but possible, so they keep the reservation and
 *     wait for reconciliation instead of being released on a technicality.
 *
 *  2. Money already recorded wins regardless of the protection window. A payment in
 *     SUCCESS/REFUND_PENDING must never let its booking be expired, even if the booking
 *     row is still PENDING because the confirmation has not been applied yet.
 *
 * Protection is keyed on `protectUntil` (a deadline the application controls) rather
 * than on status alone. Status-only protection never terminates when the provider
 * cannot be queried, which is exactly how abandoned checkouts held their seats forever.
 */
export function activePaymentProtection(now: Date) {
  return {
    none: {
      OR: [
        // Unresolved attempt, still inside — or missing — its protection window.
        {
          status: "PENDING" as const,
          OR: [
            { protectUntil: null },
            { protectUntil: { gt: now } },
          ],
        },
        // Money recorded: never expire the booking underneath it.
        { status: "SUCCESS" as const },
        { status: "REFUND_PENDING" as const },
      ],
    },
  };
}

// Caller holds the showtime lock.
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
      payments: activePaymentProtection(now),
    },
    select: { id: true, reservationId: true },
  });
  for (const booking of due) {
    await tx.booking.update({
      where: { id: booking.id },
      data: { status: "EXPIRED" },
    });
    // Close the abandoned attempts too. Leaving them PENDING would keep the
    // reconciliation worker querying a provider for a booking that no longer exists.
    await tx.payment.updateMany({
      where: { bookingId: booking.id, status: "PENDING" },
      data: {
        status: "EXPIRED",
        leaseToken: null,
        leaseUntil: null,
        nextCheckAt: null,
        reviewRequired: false,
      },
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
  const now = new Date();
  const rows = await prisma.reservation.findMany({
    where: {
      status: "ACTIVE",
      startBy: { lte: now },
      OR: [
        { booking: null },
        {
          booking: {
            status: "PENDING",
            // Same window as expireInShowtime: protection is time-bounded, so an
            // abandoned checkout cannot hold its seats indefinitely.
            payments: activePaymentProtection(now),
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
