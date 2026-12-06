/**
 * Re-arms payments that the old reconciliation worker parked in manual review, so the
 * fixed worker can reconcile them to a real conclusion.
 *
 * Why this is needed: before the NOT_FOUND fix, `querydr` answers of "no such
 * transaction" (VNPAY code 91) were classified as UNKNOWN. After five UNKNOWN passes the
 * old worker set `review_required = 1` and `next_check_at = NULL`, which removed the
 * payment from its own polling query permanently. Those bookings stayed PENDING forever:
 * the customer could neither pay again (the booking was past its payment window) nor
 * cancel (a PENDING payment blocks cancellation), and their seats were never released.
 *
 * Deploying the fixed worker is not enough on its own: it only selects rows where
 * `review_required = 0`, so these payments need to be re-armed once.
 *
 * What this script changes, per payment:
 *   review_required = 0, check_count = 0, next_check_at = now,
 *   lease_token = NULL, lease_until = NULL
 *
 * It never touches `status`, so a payment that is already SUCCESS/FAILED is ignored.
 * It only selects payments whose booking is still PENDING, because a closed booking has
 * nothing left to reconcile.
 *
 * The fixed worker will then query the gateway. If VNPAY answers 91 twice, the checkout
 * is closed and the seats are released. If it answers 99/timeout, the row keeps
 * retrying and the reservation is preserved — never released on uncertainty.
 *
 * Usage:
 *   npx tsx scripts/rearm-stuck-payments.ts            # dry run, reports only
 *   npx tsx scripts/rearm-stuck-payments.ts --apply    # perform the update
 */
import "dotenv/config";
import mariadb from "mariadb";

const APPLY = process.argv.includes("--apply");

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

interface StuckPayment {
  booking_code: string;
  booking_id: string;
  payment_id: string;
  txn_ref: string;
  check_count: number;
  review_required: number;
  expires_at: Date | null;
  protect_until: Date | null;
  held_seats: bigint | number;
}

async function main(): Promise<void> {
  console.log("==================================================================");
  console.log("🔁 RE-ARM STUCK PAYMENT RECONCILIATION");
  console.log(`   mode: ${APPLY ? "APPLY" : "DRY RUN"}`);
  console.log("==================================================================");

  const conn = await pool.getConnection();
  try {
    const rows = (await conn.query(
      `SELECT b.booking_code,
              b.id  AS booking_id,
              p.id  AS payment_id,
              p.txn_ref,
              p.check_count,
              p.review_required,
              b.expires_at,
              p.protect_until,
              (SELECT COUNT(*) FROM showtime_seats s
                WHERE s.owner_booking_id = b.id AND s.status = 'HELD') AS held_seats
         FROM payments p
         JOIN bookings b ON b.id = p.booking_id
        WHERE p.status = 'PENDING'
          AND b.status = 'PENDING'
          AND p.review_required = 1
        ORDER BY b.expires_at ASC`,
    )) as StuckPayment[];

    if (rows.length === 0) {
      console.log("\n✓ Nothing to re-arm: no PENDING booking has a parked payment.");
      return;
    }

    const totalSeats = rows.reduce((sum, row) => sum + Number(row.held_seats), 0);
    console.log(`\nFound ${rows.length} parked payment(s) holding ${totalSeats} seat(s):\n`);
    console.log(
      "  booking code            checks  seats  payment window ended",
    );
    console.log(
      "  ----------------------  ------  -----  --------------------",
    );
    for (const row of rows) {
      const ended = row.expires_at
        ? row.expires_at.toISOString().slice(0, 16).replace("T", " ")
        : "(none)";
      console.log(
        `  ${row.booking_code.padEnd(22)}  ${String(row.check_count).padStart(6)}  ${String(
          Number(row.held_seats),
        ).padStart(5)}  ${ended}`,
      );
    }

    if (!APPLY) {
      console.log("\n(dry run — nothing written; re-run with --apply)");
      console.log(
        "\nAfter applying, the worker will reconcile these on its next pass (30s interval).",
      );
      console.log(
        "Expect seats to be released only where the gateway confirms no transaction twice.",
      );
      return;
    }

    // Re-arm only the rows still matching the selection, so a payment that reached a
    // conclusion between the SELECT and the UPDATE is not revived.
    const ids = rows.map((row) => row.payment_id);
    const placeholders = ids.map(() => "?").join(", ");
    const result = await conn.query(
      `UPDATE payments
          SET review_required = 0,
              check_count = 0,
              next_check_at = CURRENT_TIMESTAMP(3),
              lease_token = NULL,
              lease_until = NULL
        WHERE id IN (${placeholders})
          AND status = 'PENDING'`,
      ids,
    );

    console.log(`\n✅ Re-armed ${result.affectedRows} payment(s).`);
    console.log(
      "   The reconciliation worker will pick them up within one interval (30s).",
    );
    console.log("   Verify with:");
    console.log(
      "     SELECT b.booking_code, b.status, p.status, p.check_count, p.review_required",
    );
    console.log(
      "       FROM bookings b JOIN payments p ON p.booking_id = b.id",
    );
    console.log(
      "      WHERE b.booking_code IN (" +
        rows.map((row) => `'${row.booking_code}'`).join(", ") +
        ");",
    );
  } finally {
    conn.release();
    await pool.end();
  }
}

main().catch((error) => {
  console.error(
    "\n❌ Failed:",
    error instanceof Error ? error.message : error,
  );
  process.exit(1);
});
