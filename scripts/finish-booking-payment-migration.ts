/**
 * Completes the data backfill of migration 20261122230000_booking_payment_consistency
 * on TiDB, which cannot run the original `CREATE TEMPORARY TABLE ... AS SELECT`.
 *
 * Context: `prisma migrate deploy` applied statements 1-23 of that migration (tables,
 * columns, indexes, foreign keys, booking reservations) and then failed at statement 24
 * with TiDB error 1105. MySQL/TiDB DDL is not transactional, so the schema part is
 * already committed and cannot be rolled back; this script performs only the remaining
 * data steps, exactly as the migration intended.
 *
 * Idempotent: safe to re-run. Every statement is scoped to rows the migration has not
 * already backfilled.
 *
 * Usage: npx tsx scripts/finish-booking-payment-migration.ts [--apply]
 *   Without --apply it only reports what would change.
 */
import "dotenv/config";
import { randomUUID } from "node:crypto";
import mariadb from "mariadb";

const APPLY = process.argv.includes("--apply");

const url = new URL(process.env.DATABASE_URL ?? "");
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

interface LegacyHold {
  user_id: string;
  showtime_id: string;
  start_by: Date;
}

async function main(): Promise<void> {
  console.log(`mode: ${APPLY ? "APPLY" : "DRY RUN"}\n`);
  const conn = await pool.getConnection();

  try {
    // ---- Step 1: group legacy unbooked HELD seats by (user, showtime) ----
    // Mirrors: CREATE TEMPORARY TABLE legacy_unbooked_holds AS SELECT UUID() ... GROUP BY
    const holds = (await conn.query(
      `SELECT held_by_user_id AS user_id, showtime_id, MIN(hold_expires_at) AS start_by
         FROM showtime_seats
        WHERE status='HELD' AND reservation_id IS NULL AND held_by_user_id IS NOT NULL
        GROUP BY held_by_user_id, showtime_id`,
    )) as LegacyHold[];

    console.log(`legacy unbooked hold groups: ${holds.length}`);
    for (const group of holds) {
      console.log(
        `  user=${group.user_id} showtime=${group.showtime_id} start_by=${group.start_by?.toISOString?.() ?? group.start_by}`,
      );
    }

    if (APPLY && holds.length > 0) {
      await conn.beginTransaction();
      try {
        for (const group of holds) {
          const reservationId = randomUUID();
          await conn.query(
            `INSERT INTO reservations (id, user_id, showtime_id, start_by, status)
             VALUES (?, ?, ?, ?, 'ACTIVE')`,
            [reservationId, group.user_id, group.showtime_id, group.start_by],
          );
          // Freeze the earliest existing deadline instead of granting fresh time.
          await conn.query(
            `UPDATE showtime_seats s
                JOIN reservations r
                  ON r.user_id = s.held_by_user_id AND r.showtime_id = s.showtime_id
                SET s.reservation_id = r.id, s.hold_expires_at = r.start_by
              WHERE s.status='HELD' AND s.reservation_id IS NULL
                AND s.held_by_user_id = ? AND s.showtime_id = ?`,
            [group.user_id, group.showtime_id],
          );
        }
        await conn.commit();
        console.log(`  ✓ inserted ${holds.length} reservation(s) and linked HELD seats`);
      } catch (error) {
        await conn.rollback();
        throw error;
      }
    }

    // ---- Step 2: protect already-charged pending payments ----
    const pending = (await conn.query(
      `SELECT COUNT(*) AS c FROM payments
        WHERE status='PENDING' AND protect_until IS NULL`,
    )) as Array<{ c: bigint | number }>;
    const pendingCount = Number(pending[0]?.c ?? 0);
    console.log(`\npending payments needing protection: ${pendingCount}`);

    if (APPLY && pendingCount > 0) {
      const result = await conn.query(
        `UPDATE payments p JOIN bookings b ON b.id = p.booking_id
            SET p.protect_until = COALESCE(b.expires_at, p.created_at),
                p.next_check_at = CURRENT_TIMESTAMP(3)
          WHERE p.status='PENDING' AND p.protect_until IS NULL`,
      );
      console.log(`  ✓ updated ${result.affectedRows} payment row(s)`);
    }

    // ---- Step 3: record legacy payment events ----
    const events = (await conn.query(
      `SELECT COUNT(*) AS c FROM payments p
        WHERE NOT EXISTS (
          SELECT 1 FROM payment_events e
           WHERE e.payment_id = p.id AND e.source='MIGRATION' AND e.outcome='LEGACY_IMPORTED'
        )`,
    )) as Array<{ c: bigint | number }>;
    const eventsCount = Number(events[0]?.c ?? 0);
    console.log(`payments missing LEGACY_IMPORTED event: ${eventsCount}`);

    if (APPLY && eventsCount > 0) {
      const result = await conn.query(
        `INSERT INTO payment_events (id, payment_id, source, outcome)
         SELECT UUID(), p.id, 'MIGRATION', 'LEGACY_IMPORTED'
           FROM payments p
          WHERE NOT EXISTS (
            SELECT 1 FROM payment_events e
             WHERE e.payment_id = p.id AND e.source='MIGRATION' AND e.outcome='LEGACY_IMPORTED'
          )`,
      );
      console.log(`  ✓ inserted ${result.affectedRows} payment_event row(s)`);
    }

    if (!APPLY) {
      console.log("\n(dry run — nothing written; re-run with --apply)");
    }
  } finally {
    conn.release();
    await pool.end();
  }
}

main().catch((error) => {
  console.error("\n❌ Failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
