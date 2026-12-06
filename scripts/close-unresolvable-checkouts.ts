/**
 * Closes checkouts that can never be resolved automatically, returning their seats.
 *
 * Context: this deployment cannot call VNPAY QueryDR at all. The merchant API requires
 * an IP allowlist and the host has no static egress IP, so every query times out
 * (~72 attempts, zero successes). Payments therefore stay PENDING forever: the customer
 * can neither pay again nor cancel, and the seats are never released.
 *
 * The reconciliation worker deliberately does NOT release on timeout — "could not ask"
 * is not "did not pay", and acting on it would refund-storm or give away a paid seat.
 * So closure has to be a deliberate, audited human decision. That is what this does.
 *
 * Safety model:
 *  - Only ADMIN-equivalent, evidence-backed closure: every row records WHO and WHY via
 *    a payment event, mirroring the audited manual-close flow.
 *  - Re-checks, under the showtime lock, that the payment is still PENDING and the
 *    booking still unresolved. A late IPN that already confirmed the ticket turns this
 *    into a no-op instead of destroying it.
 *  - If money did arrive (status SUCCESS/REFUND_PENDING), it records a refund
 *    obligation instead of releasing, so no charge is ever silently dropped.
 *  - Incoming IPN still works (VNPAY calls us; no allowlist needed), so a customer who
 *    pays late is protected by the existing late-IPN refund path.
 *
 * Usage:
 *   npx tsx scripts/close-unresolvable-checkouts.ts                     # dry run
 *   npx tsx scripts/close-unresolvable-checkouts.ts --apply             # close all
 *   npx tsx scripts/close-unresolvable-checkouts.ts --apply --reason "VNPAY allowlist blocked"
 *   npx tsx scripts/close-unresolvable-checkouts.ts --apply --booking BK-MXBDHRJC-FJPY
 */
import "dotenv/config";
import mariadb from "mariadb";

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const flagValue = (name: string): string | undefined => {
  const index = args.indexOf(name);
  return index !== -1 ? args[index + 1] : undefined;
};
const REASON =
  flagValue("--reason") ??
  "VNPAY QueryDR unreachable from this host (merchant IP allowlist); payment unverifiable";
const ONLY_BOOKING = flagValue("--booking");

const connectionUrl = process.env.DATABASE_URL;
if (!connectionUrl) throw new Error("DATABASE_URL is not set");
const url = new URL(connectionUrl);

const pool = mariadb.createPool({
  host: url.hostname,
  port: Number(url.port || 3306),
  user: decodeURIComponent(url.username),
  password: decodeURIComponent(url.password),
  database: url.pathname.replace(/^\//, ""),
  connectionLimit: 2,
  connectTimeout: 15_000,
  ...(url.searchParams.has("ssl") || url.hostname.includes("tidbcloud.com")
    ? { ssl: { rejectUnauthorized: true } }
    : {}),
});

interface Candidate {
  booking_id: string;
  booking_code: string;
  payment_id: string;
  txn_ref: string;
  amount: string;
  check_count: number;
  response_code: string | null;
  transaction_status: string | null;
  payment_created_at: Date;
  expires_at: Date | null;
  showtime_start: Date;
  held_seats: bigint | number;
}

async function main(): Promise<void> {
  console.log("==================================================================");
  console.log("🔒 CLOSE UNRESOLVABLE CHECKOUTS (audited manual closure)");
  console.log(`   mode  : ${APPLY ? "APPLY" : "DRY RUN"}`);
  console.log(`   reason: ${REASON}`);
  if (ONLY_BOOKING) console.log(`   scope : ${ONLY_BOOKING}`);
  console.log("==================================================================");

  const conn = await pool.getConnection();
  try {
    const where = ONLY_BOOKING ? "AND b.booking_code = ?" : "";
    const params = ONLY_BOOKING ? [ONLY_BOOKING] : [];
    const rows = (await conn.query(
      `SELECT b.id  AS booking_id,
              b.booking_code,
              p.id  AS payment_id,
              p.txn_ref,
              p.amount,
              p.check_count,
              p.response_code,
              p.transaction_status,
              p.created_at AS payment_created_at,
              b.expires_at,
              st.start_time AS showtime_start,
              (SELECT COUNT(*) FROM showtime_seats s
                WHERE s.owner_booking_id = b.id AND s.status = 'HELD') AS held_seats
         FROM payments p
         JOIN bookings b ON b.id = p.booking_id
         JOIN showtimes st ON st.id = b.showtime_id
        WHERE p.status = 'PENDING'
          AND b.status = 'PENDING'
          ${where}
        ORDER BY st.start_time ASC`,
      params,
    )) as Candidate[];

    if (rows.length === 0) {
      console.log("\n✓ Nothing to close: no PENDING booking has an unresolved payment.");
      return;
    }

    const totalSeats = rows.reduce((sum, row) => sum + Number(row.held_seats), 0);
    console.log(
      `\nFound ${rows.length} unresolved checkout(s) holding ${totalSeats} seat(s):\n`,
    );
    console.log("  booking code            amount      checks  seats  showtime starts");
    console.log("  ----------------------  ----------  ------  -----  ---------------");
    for (const row of rows) {
      console.log(
        `  ${row.booking_code.padEnd(22)}  ${Number(row.amount)
          .toLocaleString("en-US")
          .padStart(10)}  ${String(row.check_count).padStart(6)}  ${String(
          Number(row.held_seats),
        ).padStart(5)}  ${new Date(row.showtime_start).toISOString().slice(0, 16).replace("T", " ")}`,
      );
    }

    // A paid-but-unfulfillable payment must never be closed as "unpaid".
    const withGatewayData = rows.filter(
      (row) => row.response_code !== null || row.transaction_status !== null,
    );
    if (withGatewayData.length > 0) {
      console.log(
        `\n⚠️  ${withGatewayData.length} payment(s) already carry gateway data. Those are`,
      );
      console.log("   closed as refund obligations, not as unpaid:");
      for (const row of withGatewayData)
        console.log(
          `     ${row.booking_code} resp=${row.response_code} tx=${row.transaction_status}`,
        );
    }

    if (!APPLY) {
      console.log("\n(dry run — nothing written; re-run with --apply)");
      console.log(
        "\nEach closure will: payment -> FAILED, booking -> EXPIRED, seats -> AVAILABLE,",
      );
      console.log(
        "and write payment events recording the actor and the reason.",
      );
      return;
    }

    // Closure runs through the same transactional path the application uses, so the
    // showtime row lock, the lease check and the refund-obligation branch all apply.
    const { PrismaPaymentRepository } = await import(
      "../src/data-access/repositories/payment.repository.js"
    );
    const { prisma } = await import("../src/data-access/prisma/client.js");
    const repository = new PrismaPaymentRepository();

    let closed = 0;
    let skipped = 0;
    let refunds = 0;

    for (const row of rows) {
      // closeAbandonedPayment requires the caller to hold the reconciliation lease.
      // Take it explicitly so a concurrently running worker cannot race this closure.
      const leaseToken = `manual-close-${row.payment_id}`;
      const claimed = await conn.query(
        `UPDATE payments
            SET lease_token = ?, lease_until = DATE_ADD(NOW(3), INTERVAL 60 SECOND)
          WHERE id = ? AND status = 'PENDING'
            AND (lease_until IS NULL OR lease_until <= NOW(3))`,
        [leaseToken, row.payment_id],
      );
      if (!claimed.affectedRows) {
        console.log(`  ~ ${row.booking_code}: skipped (payment changed or leased)`);
        skipped += 1;
        continue;
      }

      const result = await repository.closeAbandonedPayment({
        paymentId: row.payment_id,
        leaseToken,
        // Never claim the gateway said "91": it was never reachable from this host.
        evidence: {
          source: "MANUAL",
          outcome: "ABANDONED_CONFIRMED",
          responseCode: REASON.slice(0, 180),
        },
      });

      if (!result.released) {
        console.log(
          `  ~ ${row.booking_code}: not closed (already resolved, or booked as refund obligation)`,
        );
        refunds += 1;
        continue;
      }

      console.log(
        `  ✓ ${row.booking_code}: closed, ${result.releasedSeatCount} seat(s) released`,
      );
      closed += 1;
    }

    console.log(`\n✅ Closed ${closed} checkout(s).`);
    if (refunds > 0) console.log(`   ${refunds} recorded as refund obligations (money present).`);
    if (skipped > 0) console.log(`   ${skipped} skipped because state changed under us.`);

    await prisma.$disconnect();
  } finally {
    conn.release();
    await pool.end();
  }
}

main().catch((error) => {
  console.error("\n❌ Failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
