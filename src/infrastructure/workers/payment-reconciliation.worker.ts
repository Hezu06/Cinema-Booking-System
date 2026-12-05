import { randomUUID } from "node:crypto";
import type {
  PaymentGateway,
  PaymentRepository,
  PaymentQueryResult,
} from "../../business/interfaces/payment.interface.js";
import { prisma } from "../../data-access/prisma/client.js";
import { PollingWorker } from "./polling-worker.js";

export class PaymentReconciliationWorker extends PollingWorker {
  constructor(
    private readonly gateway: PaymentGateway,
    private readonly payments: PaymentRepository,
    intervalMs = 30_000,
  ) {
    super(intervalMs);
  }
  async runOnce(): Promise<void> {
    const now = new Date();
    await prisma.payment.updateMany({
      where: {
        status: "PENDING",
        checkCount: { gte: 5 },
        leaseUntil: { lte: now },
      },
      data: {
        reviewRequired: true,
        nextCheckAt: null,
        leaseToken: null,
        leaseUntil: null,
      },
    });
    const due = await prisma.payment.findMany({
      where: {
        status: "PENDING",
        reviewRequired: false,
        nextCheckAt: { lte: now },
        checkCount: { lt: 5 },
        OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }],
      },
      take: 20,
      orderBy: { nextCheckAt: "asc" },
    });
    for (const payment of due) {
      const token = randomUUID();
      const claimed = await prisma.payment.updateMany({
        where: {
          id: payment.id,
          status: "PENDING",
          checkCount: payment.checkCount,
          OR: [{ leaseUntil: null }, { leaseUntil: { lte: new Date() } }],
        },
        data: {
          leaseToken: token,
          leaseUntil: new Date(Date.now() + 30_000),
          checkCount: { increment: 1 },
        },
      });
      if (!claimed.count) continue;
      let result: PaymentQueryResult = { outcome: "UNKNOWN" };
      try {
        if (this.gateway.queryPayment)
          result = await this.gateway.queryPayment({
            txnRef: payment.txnRef,
            amount: Number(payment.amount),
            createdAt: payment.createdAt,
          });
      } catch {
        /* Uncertain network results retain ownership. */
      }
      if (result.outcome !== "UNKNOWN") {
        // The repository reloads after locking. IPN can arrive during the query.
        await this.payments.processCallback(
          { ...result.data, source: "QUERY", leaseToken: token },
          (code, index) => `${code}-${index + 1}`,
        );
      }
      // Token matching fences a worker that returned after its lease was replaced.
      await prisma.$transaction(async (tx) => {
        const updated = await tx.payment.updateMany({
          where: { id: payment.id, status: "PENDING", leaseToken: token },
          data: {
            leaseToken: null,
            leaseUntil: null,
            reviewRequired: payment.checkCount + 1 >= 5,
            nextCheckAt:
              payment.checkCount + 1 >= 5
                ? null
                : new Date(
                    Date.now() +
                      Math.min(300_000, 30_000 * 2 ** payment.checkCount),
                  ),
          },
        });
        if (updated.count)
          await tx.paymentEvent.create({
            data: {
              paymentId: payment.id,
              source: "QUERY",
              outcome:
                payment.checkCount + 1 >= 5 ? "MANUAL_REVIEW" : "UNKNOWN",
            },
          });
      });
    }
  }
}
