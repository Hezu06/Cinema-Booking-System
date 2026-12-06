import type { Prisma } from "../../../generated/prisma/client.js";

/**
 * All runtime seat-ownership writers lock the parent showtime first, then read
 * current state and mutate within this transaction. No network I/O under lock.
 * READ COMMITTED prevents a pre-lock lookup from pinning a stale snapshot.
 * TiDB deployments must use pessimistic transactions (see deployment checks).
 */
export const seatOwnershipTransactionOptions = {
  isolationLevel: "ReadCommitted" as const,
  maxWait: 10_000,
  timeout: 30_000,
};

export async function lockShowtime(
  tx: Prisma.TransactionClient,
  showtimeId: string,
): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM showtimes WHERE id = ${showtimeId} FOR UPDATE
  `;
  return rows.length === 1;
}

/** Lookup locates the mutex only. Callers must re-read booking after locking. */
export async function lockBookingShowtime(
  tx: Prisma.TransactionClient,
  bookingId: string,
): Promise<boolean> {
  const booking = await tx.booking.findUnique({
    where: { id: bookingId }, select: { showtimeId: true },
  });
  return booking ? lockShowtime(tx, booking.showtimeId) : false;
}
