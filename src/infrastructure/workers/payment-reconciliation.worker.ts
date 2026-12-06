import { randomUUID } from "node:crypto";
import type {
  PaymentGateway,
  PaymentRepository,
  PaymentQueryResult,
} from "../../business/interfaces/payment.interface.js";
import { prisma } from "../../data-access/prisma/client.js";
import { PollingWorker } from "./polling-worker.js";

/**
 * How many consecutive `NOT_FOUND` answers from the gateway are required before the
 * checkout is declared abandoned and its seats go back to inventory.
 *
 * Two, not one: a single `91` can be a gateway-side replication lag that would resolve
 * on the next pass, and releasing on it would hand a paid customer's seat to someone
 * else. Two confirmations, taken on separate scheduler passes with the normal backoff
 * in between, are also cheap — the query only runs once the payment is past its
 * protection window.
 */
const NOT_FOUND_CONFIRMATIONS_REQUIRED = 2;

/** VNPAY QueryDR code for "no transaction exists for this reference". */
const TRANSACTION_NOT_FOUND_RESPONSE_CODE = "91";

/** The provider whose payments this worker is allowed to reconcile. */
export type ReconcilableProvider = "VNPAY" | "SEPAY";

export class PaymentReconciliationWorker extends PollingWorker {
  /**
   * @param provider which provider's payments this instance reconciles
   *
   * Each worker is bound to exactly one provider and filters its queries by `method`.
   * Without that filter a worker holding the VNPAY gateway would also pick up SePay rows
   * and query them with the wrong provider: VNPAY answers with its own error codes, the
   * worker records an "unknown" result, burns the attempt budget and parks the row in
   * manual review — so a legitimate SePay payment would never be reconciled and its seats
   * would be released later by expiration instead of by a provider-confirmed outcome.
   */
  constructor(
    private readonly provider: ReconcilableProvider,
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
        method: this.provider,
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
        method: this.provider,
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
      /**
       * Query with the reference the provider actually knows.
       *
       * VNPAY echoes our internal `txnRef` back, so that is what QueryDR expects. SePay
       * only ever saw the 15-character `sepayOrderCode`, and looking it up by `txnRef`
       * would return "not found" — which, for a provider whose absence-of-order is a
       * definitive answer, could release a paid customer's seats.
       */
      const providerRef =
        this.provider === "SEPAY" ? payment.sepayOrderCode : payment.txnRef;
      let result: PaymentQueryResult = { outcome: "UNKNOWN" };
      if (!providerRef) {
        // Nothing to ask the provider about; leave the row for manual review rather than
        // guessing an outcome from a reference the provider never issued.
        result = { outcome: "UNKNOWN", retryable: false };
      } else {
        try {
          if (this.gateway.queryPayment)
            result = await this.gateway.queryPayment({
              txnRef: providerRef,
              amount: Number(payment.amount),
              createdAt: payment.createdAt,
            });
        } catch {
          /* Uncertain network results retain ownership. */
        }
      }

      if (result.outcome === "NOT_FOUND") {
        await this.handleConfirmedNotFound(payment, token);
        continue;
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
              /**
               * Persist why the query did not conclude. Without this the only record of
               * a failing gateway call is the outcome "UNKNOWN" with a null code, which
               * is indistinguishable between a timeout, a DNS failure, a refused
               * connection and a rejected signature — and the host has no shell, so the
               * database is the only place this can be read.
               *
               * Both fields are kept: `errorCode` names the class of failure and
               * `responseCode` carries the specifics (HTTP status, network errno, or the
               * gateway's own code).
               */
              responseCode:
                result.outcome === "UNKNOWN"
                  ? [result.errorCode, result.responseCode]
                      .filter(
                        (part): part is string =>
                          typeof part === "string" && part.length > 0,
                      )
                      .join(":") || "NO_DIAGNOSTIC"
                  : null,
            },
          });
      });
    }
  }

  /**
   * The gateway answered `91` — definitively "no transaction for this reference".
   *
   * The first observation only records the fact and re-arms the payment for one more
   * scheduled check; the release happens on the second observation, so a transient
   * gateway lag cannot hand a paid customer's seat to someone else.
   *
   * `checkCount` is reset to 0 on each observation on purpose. The checkCount ladder
   * exists to bound "could not determine" retries; a definitive 91 is not uncertainty,
   * so counting it against that ladder would strand the payment at checkCount >= 5 and
   * make it ineligible for the very pass that releases its seats.
   */
  private async handleConfirmedNotFound(
    payment: { id: string },
    token: string,
  ): Promise<void> {
    const previousConfirmations = await prisma.paymentEvent.count({
      where: {
        paymentId: payment.id,
        source: "QUERY",
        outcome: "NOT_FOUND",
      },
    });
    const confirmations = previousConfirmations + 1;
    const shouldRelease = confirmations >= NOT_FOUND_CONFIRMATIONS_REQUIRED;

    const recorded = await prisma.payment.updateMany({
      where: { id: payment.id, status: "PENDING", leaseToken: token },
      data: {
        leaseToken: null,
        leaseUntil: null,
        checkCount: 0,
        reviewRequired: false,
        // Never null: if the release below does not happen, the row must stay eligible
        // for a later pass instead of becoming unreachable.
        nextCheckAt: new Date(Date.now() + 60_000),
      },
    });
    if (!recorded.count) return;

    await prisma.paymentEvent.create({
      data: {
        paymentId: payment.id,
        source: "QUERY",
        outcome: "NOT_FOUND",
        // The gateway's own code, so the audit trail shows which answer was counted.
        responseCode: TRANSACTION_NOT_FOUND_RESPONSE_CODE,
      },
    });

    if (!shouldRelease) return;

    // Re-take the lease: the update above cleared it so the row would be claimable.
    const reclaimToken = randomUUID();
    const reclaimed = await prisma.payment.updateMany({
      where: { id: payment.id, status: "PENDING", leaseToken: null },
      data: {
        leaseToken: reclaimToken,
        leaseUntil: new Date(Date.now() + 30_000),
      },
    });
    if (!reclaimed.count) return;

    const outcome = await this.payments.closeAbandonedPayment({
      paymentId: payment.id,
      leaseToken: reclaimToken,
    });

    if (outcome.released)
      console.log(
        `[PaymentReconciliationWorker] abandoned checkout closed: ${outcome.releasedSeatCount} seat(s) released`,
      );
  }
}
