import { prisma } from "../prisma/client.js";
import { lockShowtime, seatOwnershipTransactionOptions } from "./seat-ownership-lock.js";

interface ExpirationScope {
  bookingId?: string;
  userId?: string;
}

/** Candidate discovery is only a hint. Re-read expiry/ownership under the mutex. */
export async function expireStaleBookings(scope: ExpirationScope = {}): Promise<void> {
  const filter = {
    status: "PENDING" as const,
    expiresAt: { lte: new Date() },
    ...(scope.bookingId ? { id: scope.bookingId } : {}),
    ...(scope.userId ? { userId: scope.userId } : {}),
  };
  const candidates = await prisma.booking.findMany({
    where: filter, select: { showtimeId: true }, distinct: ["showtimeId"],
  });
  // One parent per transaction: no cross-showtime lock-order cycle.
  for (const { showtimeId } of candidates) {
    await prisma.$transaction(async (tx) => {
      if (!await lockShowtime(tx, showtimeId)) return;
      const now = new Date();
      const staleBookings = await tx.booking.findMany({
        where: { ...filter, showtimeId, expiresAt: { lte: now } },
        select: { id: true, userId: true, bookingSeats: { select: { showtimeSeatId: true } } },
      });
      for (const booking of staleBookings) {
        const expired = await tx.booking.updateMany({
          where: { id: booking.id, status: "PENDING", expiresAt: { lte: now } },
          data: { status: "EXPIRED" },
        });
        if (expired.count === 0) continue;
        await tx.payment.updateMany({
          where: { bookingId: booking.id, status: "PENDING" }, data: { status: "EXPIRED" },
        });
        await tx.showtimeSeat.updateMany({
          where: {
            id: { in: booking.bookingSeats.map((seat) => seat.showtimeSeatId) },
            status: "HELD", heldByUserId: booking.userId, holdExpiresAt: { lte: now },
          },
          data: { status: "AVAILABLE", heldByUserId: null, holdExpiresAt: null },
        });
      }
    }, seatOwnershipTransactionOptions);
  }
}

/** Shared by the seat map and worker; never release from a stale candidate read. */
export async function releaseExpiredSeatHolds(showtimeId?: string): Promise<number> {
  const candidates = showtimeId ? [{ showtimeId }] : await prisma.showtimeSeat.findMany({
    where: { status: "HELD", holdExpiresAt: { lte: new Date() } },
    select: { showtimeId: true }, distinct: ["showtimeId"],
  });
  let count = 0;
  for (const candidate of candidates) {
    count += await prisma.$transaction(async (tx) => {
      if (!await lockShowtime(tx, candidate.showtimeId)) return 0;
      const released = await tx.showtimeSeat.updateMany({
        where: { showtimeId: candidate.showtimeId, status: "HELD", holdExpiresAt: { lte: new Date() } },
        data: { status: "AVAILABLE", heldByUserId: null, holdExpiresAt: null },
      });
      return released.count;
    }, seatOwnershipTransactionOptions);
  }
  return count;
}
