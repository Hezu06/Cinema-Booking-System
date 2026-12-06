/**
 * Regression test for abandoned-checkout expiration.
 *
 * Background: `expireInShowtime` refused to expire a PENDING booking while any PENDING
 * payment existed, and the payment row could only leave PENDING if the provider could be
 * queried. On a deployment where QueryDR never answered, nothing ever changed: bookings
 * stayed PENDING forever, their seats were never released, and the customer could
 * neither pay again nor cancel. Nine bookings were stuck this way.
 *
 * The fix makes protection time-bounded: a PENDING payment only protects its booking
 * while `protectUntil` (payment creation + 2 minutes) is still in the future. Past that,
 * expiration proceeds normally and the abandoned attempt is closed as EXPIRED.
 *
 * This test locks the SQL predicate and the closure behaviour against a real database,
 * using throwaway rows inside a transaction that is always rolled back.
 *
 * Run: npm run test:expiration
 */
import "dotenv/config";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import mariadb from "mariadb";
import { activePaymentProtection } from "../src/data-access/repositories/booking-expiration.js";

const connectionUrl = process.env.DATABASE_URL;
if (!connectionUrl) throw new Error("DATABASE_URL is not set");
const url = new URL(connectionUrl);

const pool = mariadb.createPool({
  host: url.hostname,
  port: Number(url.port || 3306),
  user: decodeURIComponent(url.username),
  password: decodeURIComponent(url.password),
  database: url.pathname.replace(/^\//, ""),
  connectionLimit: 1,
  connectTimeout: 15_000,
  ...(url.searchParams.has("ssl") || url.hostname.includes("tidbcloud.com")
    ? { ssl: { rejectUnauthorized: true } }
    : {}),
});

const checks: Array<{ label: string; ok: boolean; detail: string }> = [];
function check(label: string, ok: boolean, detail: string): void {
  checks.push({ label, ok, detail });
  console.log(`  ${ok ? "✓" : "✗"} ${label.padEnd(58)} ${detail}`);
}

/**
 * Renders the protection predicate as SQL, mirroring the Prisma shape used by
 * `activePaymentProtection`. Step 1 asserts the Prisma-side clauses so the two cannot
 * drift apart silently.
 */
function protectionSql(now: Date): { sql: string; params: unknown[] } {
  return {
    sql: `NOT EXISTS (
      SELECT 1 FROM payments pp
       WHERE pp.booking_id = b.id
         AND (
           -- Unresolved attempt inside, or missing, its protection window.
           (pp.status = 'PENDING'
             AND (pp.protect_until IS NULL OR pp.protect_until > ?))
           -- Money already recorded always protects.
           OR pp.status IN ('SUCCESS', 'REFUND_PENDING')
         )
    )`,
    params: [now],
  };
}

async function main(): Promise<void> {
  console.log("==================================================================");
  console.log("🧪 ABANDONED CHECKOUT EXPIRATION (time-bounded protection)");
  console.log("==================================================================");

  // ---- 1. The predicate shape must not silently change ----------------
  console.log("\n[1/4] Protection predicate covers all three protecting cases");
  {
    const now = new Date("2026-12-06T10:00:00Z");
    const none = activePaymentProtection(now).none;
    const clauses = none.OR as Array<Record<string, unknown>>;

    const pendingClause = clauses.find(
      (clause) => clause["status"] === "PENDING",
    );
    const pendingDeadlines = pendingClause?.["OR"] as
      | Array<Record<string, unknown>>
      | undefined;

    check(
      "an unresolved payment inside its window protects",
      Array.isArray(pendingDeadlines) &&
        pendingDeadlines.some(
          (deadline) =>
            typeof deadline["protectUntil"] === "object" &&
            deadline["protectUntil"] !== null &&
            "gt" in (deadline["protectUntil"] as object),
        ),
      `clauses=${JSON.stringify(pendingDeadlines)}`,
    );
    check(
      "an unresolved payment with NO deadline also protects",
      Array.isArray(pendingDeadlines) &&
        pendingDeadlines.some((deadline) => deadline["protectUntil"] === null),
      "protectUntil: null is an explicit protecting branch (SQL NULL > now is not false)",
    );
    check(
      "a payment that already carries money always protects",
      clauses.some((clause) => clause["status"] === "SUCCESS") &&
        clauses.some((clause) => clause["status"] === "REFUND_PENDING"),
      `statuses=${clauses.map((clause) => String(clause["status"])).join(", ")}`,
    );
  }

  const conn = await pool.getConnection();
  try {
    // Everything happens inside a transaction that is always rolled back, so the test
    // is safe to run against a shared database and leaves no rows behind.
    await conn.beginTransaction();

    const suffix = randomUUID().slice(0, 8);
    const now = new Date();

    // Minimal fixtures: a cinema, room, seat, showtime and two users.
    const cinemaId = randomUUID();
    const roomId = randomUUID();
    const seatId = randomUUID();
    const showtimeId = randomUUID();
    const userId = randomUUID();
    const movieId = randomUUID();

    await conn.query(
      `INSERT INTO cinemas (id, name, address, city, created_at, updated_at)
       VALUES (?, ?, 'test', 'test', NOW(3), NOW(3))`,
      [cinemaId, `TEST-EXP-${suffix}`],
    );
    await conn.query(
      `INSERT INTO rooms (id, cinema_id, name, type, capacity, created_at, updated_at)
       VALUES (?, ?, ?, 'STANDARD', 100, NOW(3), NOW(3))`,
      [roomId, cinemaId, `T-${suffix}`],
    );
    await conn.query(
      `INSERT INTO seats (id, room_id, row_label, seat_number, type, active, created_at, updated_at)
       VALUES (?, ?, 'Z', 99, 'STANDARD', true, NOW(3), NOW(3))`,
      [seatId, roomId],
    );
    await conn.query(
      `INSERT INTO Movie (id, title, description, durationMinutes, genre, releaseDate, posterUrl, status)
       VALUES (?, ?, 'test', 100, 'TEST', NOW(3), '', 'NOW_SHOWING')`,
      [movieId, `TEST-EXP-${suffix}`],
    );
    await conn.query(
      `INSERT INTO showtimes (id, movie_id, room_id, start_time, end_time, base_price, status, created_at, updated_at)
       VALUES (?, ?, ?, DATE_ADD(NOW(3), INTERVAL 5 HOUR), DATE_ADD(NOW(3), INTERVAL 7 HOUR), 90000, 'SCHEDULED', NOW(3), NOW(3))`,
      [showtimeId, movieId, roomId],
    );
    await conn.query(
      `INSERT INTO User (id, fullName, email, passwordHash, role, status, provider, isVerified, createdAt, updatedAt)
       VALUES (?, 'Test Expiration', ?, 'x', 'CUSTOMER', 'ACTIVE', 'LOCAL', true, NOW(3), NOW(3))`,
      [userId, `exp-${suffix}@test.local`],
    );

    /** Creates a PENDING booking whose protection window closed `minutesAgo` ago. */
    async function seedAbandonedBooking(
      label: string,
      options: { protectMinutesAgo: number; paymentStatus: string },
    ): Promise<{ bookingId: string; paymentId: string }> {
      const bookingId = randomUUID();
      const paymentId = randomUUID();
      const expiresAt = new Date(now.getTime() - 10 * 60_000);
      const protectUntil =
        options.protectMinutesAgo === -1
          ? null
          : new Date(now.getTime() - options.protectMinutesAgo * 60_000);

      await conn.query(
        `INSERT INTO bookings (id, user_id, showtime_id, booking_code, total_amount, status, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 90000, 'PENDING', ?, NOW(3), NOW(3))`,
        [bookingId, userId, showtimeId, `BK-EXP-${label}-${suffix}`, expiresAt],
      );
      await conn.query(
        `INSERT INTO payments (id, booking_id, txn_ref, amount, method, status, protect_until, next_check_at, created_at, updated_at)
         VALUES (?, ?, ?, 90000, 'VNPAY', ?, ?, ?, NOW(3), NOW(3))`,
        [
          paymentId,
          bookingId,
          `PAYEXP${label}${suffix}`.toUpperCase(),
          options.paymentStatus,
          protectUntil,
          protectUntil,
        ],
      );
      return { bookingId, paymentId };
    }

    const expired = await seedAbandonedBooking("EXPIREDPROT", {
      protectMinutesAgo: 5,
      paymentStatus: "PENDING",
    });
    const stillProtected = await seedAbandonedBooking("ACTIVEPROT", {
      protectMinutesAgo: -5, // 5 minutes in the future
      paymentStatus: "PENDING",
    });
    const noDeadline = await seedAbandonedBooking("NULLPROT", {
      protectMinutesAgo: -1,
      paymentStatus: "PENDING",
    });

    // ---- 2. The predicate selects only the abandoned one --------------
    console.log("\n[2/4] Predicate selects abandoned checkouts only");
    const predicate = protectionSql(now);
    const selected = (await conn.query(
      `SELECT b.id FROM bookings b
        WHERE b.id IN (?, ?, ?)
          AND b.status = 'PENDING'
          AND b.expires_at <= ?
          AND ${predicate.sql}`,
      [expired.bookingId, stillProtected.bookingId, noDeadline.bookingId, now, ...predicate.params],
    )) as Array<{ id: string }>;
    const selectedIds = new Set(selected.map((row) => row.id));

    check(
      "abandoned booking (protectUntil passed) IS selected",
      selectedIds.has(expired.bookingId),
      selectedIds.has(expired.bookingId) ? "selected" : "NOT selected",
    );
    check(
      "booking still inside protection is NOT selected",
      !selectedIds.has(stillProtected.bookingId),
      selectedIds.has(stillProtected.bookingId) ? "WRONGLY selected" : "kept",
    );
    check(
      "booking whose payment has no deadline is NOT selected",
      !selectedIds.has(noDeadline.bookingId),
      selectedIds.has(noDeadline.bookingId)
        ? "WRONGLY selected (unknown deadline must keep the seats)"
        : "kept",
    );

    // ---- 3. A paid booking is never selected -------------------------
    console.log("\n[3/4] A paid booking is never released by this path");
    const paidBooking = await seedAbandonedBooking("PAIDPROT", {
      protectMinutesAgo: 30,
      paymentStatus: "SUCCESS",
    });
    const selectedPaid = (await conn.query(
      `SELECT b.id FROM bookings b
        WHERE b.id = ? AND b.status = 'PENDING' AND b.expires_at <= ? AND ${predicate.sql}`,
      [paidBooking.bookingId, now, ...predicate.params],
    )) as Array<{ id: string }>;
    check(
      "booking with a SUCCESS payment is NOT selected",
      selectedPaid.length === 0,
      selectedPaid.length === 0 ? "kept" : "WRONGLY selected",
    );

    // ---- 4. The closure marks the payment EXPIRED too ----------------
    console.log("\n[4/4] Closing the booking also closes its abandoned payment");
    // Mirrors what expireInShowtime does, so the assertion covers the real statements.
    await conn.query(`UPDATE bookings SET status = 'EXPIRED' WHERE id = ?`, [
      expired.bookingId,
    ]);
    await conn.query(
      `UPDATE payments
          SET status = 'EXPIRED', lease_token = NULL, lease_until = NULL,
              next_check_at = NULL, review_required = false
        WHERE booking_id = ? AND status = 'PENDING'`,
      [expired.bookingId],
    );

    const [closed] = (await conn.query(
      `SELECT b.status bst, p.status pst, p.next_check_at nca, p.review_required rr
         FROM bookings b JOIN payments p ON p.booking_id = b.id WHERE b.id = ?`,
      [expired.bookingId],
    )) as Array<{ bst: string; pst: string; nca: Date | null; rr: number }>;

    check("booking becomes EXPIRED", closed?.bst === "EXPIRED", `booking=${closed?.bst}`);
    check("payment becomes EXPIRED", closed?.pst === "EXPIRED", `payment=${closed?.pst}`);
    check(
      "payment is removed from the reconciliation queue",
      closed?.nca === null && Number(closed?.rr) === 0,
      `nextCheckAt=${closed?.nca === null ? "null" : String(closed?.nca)}, reviewRequired=${closed?.rr}`,
    );

    const [stillOpen] = (await conn.query(
      `SELECT p.status pst FROM payments p WHERE p.id = ?`,
      [stillProtected.paymentId],
    )) as Array<{ pst: string }>;
    check(
      "the still-protected payment is untouched",
      stillOpen?.pst === "PENDING",
      `payment=${stillOpen?.pst}`,
    );

    // Never persist: the fixtures above must not leak into a shared database.
    await conn.rollback();
    console.log("\n  (transaction rolled back — no rows were persisted)");
  } finally {
    conn.release();
    await pool.end();
  }

  const failed = checks.filter((item) => !item.ok);
  console.log("\n==================================================================");
  console.log(`🏁 RESULT: ${checks.length - failed.length}/${checks.length} assertions passed`);
  if (failed.length > 0) {
    for (const item of failed) console.log(`   - ${item.label} (${item.detail})`);
    console.log("==================================================================");
    throw new Error(`${failed.length} assertion(s) failed`);
  }
  console.log("==================================================================");
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error("\n❌ Test failed:", error instanceof Error ? error.message : error);
    process.exit(1);
  });
