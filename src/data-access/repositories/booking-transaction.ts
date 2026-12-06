import { prisma } from "../prisma/client.js";
import type { Prisma } from "../../../generated/prisma/client.js";

export type BookingTransaction = Prisma.TransactionClient;

// Every writer in the booking lifecycle locks the screening first. ReadCommitted
// makes the reads after a lock wait see the latest committed owner and state.
export function withShowtimeLock<T>(
  showtimeId: string,
  run: (tx: BookingTransaction) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM showtimes WHERE id = ${showtimeId} FOR UPDATE`;
      return run(tx);
    },
    { isolationLevel: "ReadCommitted", maxWait: 10_000, timeout: 15_000 },
  );
}

export async function releaseOwnedSeats(
  tx: BookingTransaction,
  bookingId: string,
): Promise<number> {
  const result = await tx.showtimeSeat.updateMany({
    where: { ownerBookingId: bookingId, status: { in: ["HELD", "BOOKED"] } },
    data: {
      status: "AVAILABLE",
      reservationId: null,
      ownerBookingId: null,
      heldByUserId: null,
      holdExpiresAt: null,
    },
  });
  return result.count;
}

export async function recordRefundObligation(
  tx: BookingTransaction,
  paymentId: string,
  reason: string,
): Promise<void> {
  const payment = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
  });
  if (payment.status === "REFUNDED") return;
  await tx.refund.upsert({
    where: { paymentId },
    update: {},
    create: {
      paymentId,
      refundCode: `REF${paymentId.replaceAll("-", "")}`,
      amount: payment.amount,
      reason,
      status: "PENDING",
    },
  });
  await tx.payment.update({
    where: { id: paymentId },
    data: { status: "REFUND_PENDING" },
  });
  await tx.paymentEvent.create({
    data: { paymentId, source: "BUSINESS", outcome: "REFUND_REQUIRED" },
  });
}
