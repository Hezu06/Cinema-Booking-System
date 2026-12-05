import { randomUUID } from "node:crypto";
import { prisma } from "../prisma/client.js";

export const OUTBOX_MAX_ATTEMPTS = 5;
export class PrismaOutboxRepository {
  async claim() {
    const now = new Date();
    // A process can die on its final claim. Make that row visibly exhausted.
    await prisma.outboxMessage.updateMany({
      where: {
        status: "PROCESSING",
        leaseUntil: { lte: now },
        attempts: { gte: OUTBOX_MAX_ATTEMPTS },
      },
      data: {
        status: "DEAD",
        leaseToken: null,
        leaseUntil: null,
        lastError: "Worker lease expired after final attempt",
      },
    });
    const rows = await prisma.outboxMessage.findMany({
      where: {
        attempts: { lt: OUTBOX_MAX_ATTEMPTS },
        OR: [
          { status: "PENDING", nextAttemptAt: { lte: now } },
          { status: "PROCESSING", leaseUntil: { lte: now } },
        ],
      },
      orderBy: { nextAttemptAt: "asc" },
      take: 20,
    });
    for (const row of rows) {
      const token = randomUUID();
      const result = await prisma.outboxMessage.updateMany({
        where: {
          id: row.id,
          attempts: row.attempts,
          OR: [
            { status: "PENDING", nextAttemptAt: { lte: now } },
            { status: "PROCESSING", leaseUntil: { lte: now } },
          ],
        },
        data: {
          status: "PROCESSING",
          attempts: { increment: 1 },
          leaseToken: token,
          leaseUntil: new Date(Date.now() + 60_000),
        },
      });
      if (result.count)
        return { ...row, attempts: row.attempts + 1, leaseToken: token };
    }
    return null;
  }
  async complete(id: string, token: string, skipped = false) {
    return prisma.outboxMessage.updateMany({
      where: {
        id,
        leaseToken: token,
        status: "PROCESSING",
        leaseUntil: { gt: new Date() },
      },
      data: {
        status: skipped ? "SKIPPED" : "SENT",
        sentAt: skipped ? null : new Date(),
        leaseToken: null,
        leaseUntil: null,
        lastError: null,
      },
    });
  }
  async fail(id: string, token: string, attempts: number) {
    return prisma.outboxMessage.updateMany({
      where: {
        id,
        leaseToken: token,
        status: "PROCESSING",
        leaseUntil: { gt: new Date() },
      },
      data: {
        status: attempts >= OUTBOX_MAX_ATTEMPTS ? "DEAD" : "PENDING",
        leaseToken: null,
        leaseUntil: null,
        nextAttemptAt: new Date(
          Date.now() +
            Math.random() * Math.min(300_000, 10_000 * 2 ** attempts),
        ),
        lastError: "Email provider did not confirm acceptance",
      },
    });
  }
}
