/**
 * Data-integrity acceptance test: seat contention, concurrent booking, duplicate submit.
 *
 * Why this cannot be a unit test
 * ------------------------------
 * The guarantee under test lives in the database, not in TypeScript:
 *
 *   src/data-access/repositories/booking-transaction.ts
 *     SELECT id FROM showtimes WHERE id = ? FOR UPDATE
 *
 * `FOR UPDATE` is a MySQL/TiDB row lock. Mocking the repository removes the only
 * mechanism that can serialise two concurrent writers, so a mocked test passes no matter
 * what the real code does. These invariants require real connections racing each other
 * against a real database.
 *
 * Why it calls the repositories instead of HTTP
 * ---------------------------------------------
 * Over HTTP this would mostly measure the rate limiter: `/auth/register` and `/auth/login`
 * allow 5 requests per minute, and login refuses unverified accounts, so a 6-way race
 * cannot even start without fabricating verification state. The property under test begins
 * at `PrismaBookingRepository` / `PrismaPaymentRepository`, which is exactly where the lock
 * and the unique constraints are enforced. Express adds nothing to that proof.
 *
 * Invariants proven
 * -----------------
 *  1. N users hold the same seat at once    -> exactly one wins, the rest get ConflictError.
 *  2. The seat afterwards names one reservation and one holder.
 *  3. Submitting the same hold twice        -> one booking (`bookings.reservation_id` unique).
 *  4. A hold cannot be spent by another user.
 *  5. Replaying one Idempotency-Key         -> the same payment row.
 *  6. Two different keys on one booking     -> still one live attempt.
 *  7. Confirming the same payment twice     -> one ticket per seat, one outbox message.
 *  8. Whole-database sweeps show no new contradiction.
 *
 * Invariant 7 is the one that answers "gửi lặp có tạo vé trùng không": tickets are written
 * inside `processCallback`, behind a status check that is only meaningful under the lock.
 *
 * Safety
 * ------
 * This test WRITES rows and then removes them. It points `DATABASE_URL` at a database whose
 * name contains "bench" and refuses to run otherwise, because `.env` in this project points
 * at the shared production TiDB. Every row it creates is tracked by id and deleted in FK
 * order; seats it touched are restored to AVAILABLE. Standard out is never empty mid-run,
 * so a crash still leaves a list of what to look for (`integrity-*@test.local`).
 *
 * Usage:
 *   npm run test:integrity
 *   npm run test:integrity -- --concurrency 8 --rounds 5
 *   npm run test:integrity -- --database cinema_bench_sandbox
 */
import "dotenv/config";
import { randomUUID } from "node:crypto";
import mariadb from "mariadb";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
function flagValue(name: string): string | undefined {
  const index = args.indexOf(name);
  return index !== -1 ? args[index + 1] : undefined;
}
const CONCURRENCY = Math.max(2, Number(flagValue("--concurrency") ?? "6"));
const ROUNDS = Math.max(1, Number(flagValue("--rounds") ?? "3"));
const ALLOW_ANY_DB = args.includes("--allow-any-db");
const TARGET_DB = flagValue("--database") ?? "cinema_bench";

const rawUrl = process.env.DATABASE_URL;
if (!rawUrl) throw new Error("DATABASE_URL is not set");

const sourceUrl = new URL(rawUrl);
const benchUrl = new URL(rawUrl);
benchUrl.pathname = `/${TARGET_DB}`;

/**
 * Redirect the application at the bench database *before* importing anything that builds a
 * Prisma client. `src/data-access/prisma/client.ts` reads `DATABASE_URL` at module load, so
 * the dynamic imports below are what make this ordering work — a top-level `import` would
 * be hoisted above this assignment and connect to production.
 */
process.env.DATABASE_URL = benchUrl.toString();
const DATABASE = benchUrl.pathname.replace(/^\//, "");

if (!/bench/i.test(DATABASE) && !ALLOW_ANY_DB) {
  throw new Error(
    `Từ chối chạy: database "${DATABASE}" không giống DB bench.\n` +
      "Script này TẠO users/bookings/payments/tickets rồi xoá chúng. Trỏ DATABASE_URL " +
      "vào cinema_bench, hoặc thêm --allow-any-db nếu bạn thật sự muốn chạy trên DB này.",
  );
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

interface Check {
  label: string;
  ok: boolean;
  detail: string;
}
const checks: Check[] = [];
function check(label: string, ok: boolean, detail: string): void {
  checks.push({ label, ok, detail });
  console.log(`  ${ok ? "✓" : "✗"} ${label.padEnd(58)} ${detail}`);
}

// ---------------------------------------------------------------------------
// Raw connection for fixtures, force-seeding and the SQL sweeps
// ---------------------------------------------------------------------------

function connect(): Promise<mariadb.Connection> {
  const needsSsl =
    sourceUrl.searchParams.has("ssl") ||
    sourceUrl.searchParams.has("sslaccept") ||
    sourceUrl.hostname.includes("tidbcloud.com");
  return mariadb.createConnection({
    host: sourceUrl.hostname,
    port: Number(sourceUrl.port || 3306),
    user: decodeURIComponent(sourceUrl.username),
    password: decodeURIComponent(sourceUrl.password),
    database: DATABASE,
    connectTimeout: 15_000,
    ...(needsSsl ? { ssl: { rejectUnauthorized: true } } : {}),
  });
}

interface Sweep {
  label: string;
  /** A `SELECT COUNT(*) AS c` query; anything above the baseline is a contradiction. */
  sql: string;
}

/**
 * Whole-database invariants.
 *
 * Each query must be *satisfiable* — a check that cannot fail proves nothing. Two tempting
 * ones are deliberately absent because they are unrepresentable and would always pass:
 *  - "a showtime_seat row owned by two bookings": one row holds one `owner_booking_id`.
 *  - "two tickets for one booking_seat": `tickets.booking_seat_id` is `@unique`.
 * The reachable form of both is queried through the join: one seat across two live bookings.
 */
const SWEEPS: Sweep[] = [
  {
    label: "một ghế không nằm trong hai đơn còn sống",
    sql: `SELECT COUNT(*) AS c FROM (
            SELECT bs.showtime_seat_id
              FROM booking_seats bs
              JOIN bookings b ON b.id = bs.booking_id
             WHERE b.status IN ('PENDING','CONFIRMED')
             GROUP BY bs.showtime_seat_id
            HAVING COUNT(DISTINCT bs.booking_id) > 1
          ) t`,
  },
  {
    label: "một ghế không có vé sống từ hai đơn",
    sql: `SELECT COUNT(*) AS c FROM (
            SELECT bs.showtime_seat_id
              FROM tickets t
              JOIN booking_seats bs ON bs.id = t.booking_seat_id
             WHERE t.status <> 'CANCELLED'
             GROUP BY bs.showtime_seat_id
            HAVING COUNT(DISTINCT t.booking_id) > 1
          ) t`,
  },
  {
    label: "booking CONFIRMED thì ghế phải BOOKED",
    sql: `SELECT COUNT(*) AS c FROM bookings b
            JOIN booking_seats bs ON bs.booking_id = b.id
            JOIN showtime_seats s ON s.id = bs.showtime_seat_id
           WHERE b.status = 'CONFIRMED' AND s.status <> 'BOOKED'`,
  },
  {
    label: "ghế không trỏ tới đơn đã huỷ/hết hạn",
    sql: `SELECT COUNT(*) AS c FROM showtime_seats s
            JOIN bookings b ON b.id = s.owner_booking_id
           WHERE s.status IN ('HELD','BOOKED') AND b.status IN ('CANCELLED','EXPIRED')`,
  },
  {
    label: "ghế thuộc một đơn thì phải có reservation",
    /**
     * Scoped to seats that are actually part of a booking, deliberately.
     *
     * An unscoped version counts every BOOKED seat with a null `reservation_id`, and the
     * bench database carries 36 such rows cloned from the seed data (BOOKED, no booking,
     * no holder — a demo artefact, identical in production). Counting them forever would
     * mean the check passes at `36 <= 36` and can never notice a *new* orphan. Scoping to
     * seats that hang off a booking keeps the invariant satisfiable, and reports the seed
     * rows separately below as data hygiene rather than as a pass.
     */
    sql: `SELECT COUNT(*) AS c FROM showtime_seats s
           WHERE s.status IN ('HELD','BOOKED') AND s.reservation_id IS NULL
             AND EXISTS (SELECT 1 FROM booking_seats bs WHERE bs.showtime_seat_id = s.id)`,
  },
  {
    label: "booking còn sống thì phải có ghế",
    sql: `SELECT COUNT(*) AS c FROM bookings b
           WHERE b.status IN ('PENDING','CONFIRMED')
             AND NOT EXISTS (SELECT 1 FROM booking_seats bs WHERE bs.booking_id = b.id)`,
  },
];

async function runSweeps(admin: mariadb.Connection): Promise<number[]> {
  const counts: number[] = [];
  for (const sweep of SWEEPS) {
    const rows = (await admin.query(sweep.sql)) as Array<{ c: bigint | number }>;
    counts.push(Number(rows[0]?.c ?? 0));
  }
  return counts;
}

/**
 * Proves every sweep is satisfiable.
 *
 * A green run only means the invariants held; it does not show the checks were capable of
 * failing. So each contradiction is planted inside a transaction on the same connection,
 * the sweep is re-run and must now report at least one row, and the transaction is rolled
 * back. A sweep that stays at zero here is a broken query, not a clean database.
 */
async function proveSweeps(admin: mariadb.Connection, showtimeId: string): Promise<boolean[]> {
  const seatRows = (await admin.query(
    `SELECT id FROM showtime_seats WHERE showtime_id = ? ORDER BY seat_id LIMIT 6`,
    [showtimeId],
  )) as Array<{ id: string }>;
  if (seatRows.length < 6) return SWEEPS.map(() => false);
  const seat = seatRows.map((row) => row.id);

  const bookings = [randomUUID(), randomUUID()];
  const userId = created.userIds[0]!;
  const now = new Date();
  const insertBooking = async (id: string, status: string, withReservation: boolean) => {
    await admin.query(
      `INSERT INTO bookings (id, user_id, showtime_id, booking_code, total_amount, status,
                             expires_at, reservation_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, 100000, ?, NULL, NULL, ?, ?)`,
      [id, userId, showtimeId, `PROVE-${id.slice(0, 8)}`, status, now, now],
    );
    if (withReservation) {
      // Not needed for any sweep; kept as a hook so the caller reads clearly.
    }
  };
  const insertBookingSeat = async (bookingId: string, showtimeSeatId: string) => {
    await admin.query(
      `INSERT INTO booking_seats (id, booking_id, showtime_seat_id, price, created_at)
       VALUES (?, ?, ?, 100000, ?)`,
      [randomUUID(), bookingId, showtimeSeatId, now],
    );
  };

  await admin.beginTransaction();
  try {
    // 1 — one seat inside two live bookings.
    await insertBooking(bookings[0]!, "PENDING", false);
    await insertBooking(bookings[1]!, "CONFIRMED", false);
    await insertBookingSeat(bookings[0]!, seat[0]!);
    await insertBookingSeat(bookings[1]!, seat[0]!);

    // 2 — one seat with two live tickets from two bookings.
    await insertBookingSeat(bookings[0]!, seat[1]!);
    await insertBookingSeat(bookings[1]!, seat[1]!);
    const bsRows = (await admin.query(
      "SELECT id FROM booking_seats WHERE showtime_seat_id = ?",
      [seat[1]],
    )) as Array<{ id: string }>;
    for (const [index, row] of bsRows.entries()) {
      await admin.query(
        `INSERT INTO tickets (id, booking_id, booking_seat_id, ticket_code, qr_code, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'VALID', ?, ?)`,
        [
          randomUUID(),
          bookings[index === 0 ? 0 : 1]!,
          row.id,
          `PROVE-T-${randomUUID().slice(0, 8)}`,
          `TICKET:prove`,
          now,
          now,
        ],
      );
    }

    // 3 — CONFIRMED booking whose seat is not BOOKED.
    await insertBookingSeat(bookings[1]!, seat[2]!);
    await admin.query("UPDATE showtime_seats SET status='AVAILABLE' WHERE id = ?", [seat[2]]);

    // 4 — seat pointing at a cancelled booking.
    await admin.query(
      `INSERT INTO bookings (id, user_id, showtime_id, booking_code, total_amount, status,
                             expires_at, reservation_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, 100000, 'CANCELLED', NULL, NULL, ?, ?)`,
      [randomUUID(), userId, showtimeId, `PROVE-CANCEL-${randomUUID().slice(0, 6)}`, now, now],
    );
    const cancelled = (await admin.query(
      "SELECT id FROM bookings WHERE booking_code LIKE 'PROVE-CANCEL-%' ORDER BY created_at DESC LIMIT 1",
    )) as Array<{ id: string }>;
    await admin.query("UPDATE showtime_seats SET status='BOOKED', owner_booking_id=? WHERE id = ?", [
      cancelled[0]!.id,
      seat[3],
    ]);

    // 5 — seat inside a booking but with no reservation.
    await insertBookingSeat(bookings[0]!, seat[4]!);
    await admin.query("UPDATE showtime_seats SET status='BOOKED', reservation_id=NULL WHERE id = ?", [seat[4]]);

    // 6 — live booking with no seats at all.
    await insertBooking(randomUUID(), "PENDING", false);

    const planted = await runSweeps(admin);
    const caught = planted.map((count, index) => count > 0);
    SWEEPS.forEach((sweep, index) => {
      if (!caught[index]) console.log(`      ⚠️ sweep không phát hiện được vi phạm: ${sweep.label}`);
    });
    return caught;
  } finally {
    await admin.rollback();
    // Restore the seat rows the proof mutated; rollback covers these too, but the UPDATEs
    // above ran inside the same transaction so the rollback is what undoes them.
  }
}

// ---------------------------------------------------------------------------
// Tracked fixture cleanup
// ---------------------------------------------------------------------------

const created = {
  userIds: [] as string[],
  reservationIds: [] as string[],
  bookingIds: [] as string[],
  showtimeSeatIds: new Set<string>(),
};

async function cleanup(admin: mariadb.Connection): Promise<void> {
  const seats = [...created.showtimeSeatIds];
  const bookings = created.bookingIds;
  const reservations = created.reservationIds;
  const users = created.userIds;
  const inList = (values: string[]): string => values.map(() => "?").join(",");

  // Restore seats first: `showtime_seats.reservation_id` and `owner_booking_id` are
  // Restrict, so a stale reference blocks deleting the row it points at.
  if (seats.length > 0) {
    await admin.query(
      `UPDATE showtime_seats
          SET status='AVAILABLE', reservation_id=NULL, owner_booking_id=NULL,
              held_by_user_id=NULL, hold_expires_at=NULL
        WHERE id IN (${inList(seats)})`,
      seats,
    );
  }
  if (bookings.length > 0) {
    const paymentIds = `SELECT id FROM payments WHERE booking_id IN (${inList(bookings)})`;
    await admin.query(`DELETE FROM payment_events WHERE payment_id IN (${paymentIds})`, bookings);
    await admin.query(`DELETE FROM checkout_keys WHERE booking_id IN (${inList(bookings)})`, bookings);
    await admin.query(`DELETE FROM refunds WHERE payment_id IN (${paymentIds})`, bookings);
    await admin.query(`DELETE FROM payments WHERE booking_id IN (${inList(bookings)})`, bookings);
    await admin.query(`DELETE FROM tickets WHERE booking_id IN (${inList(bookings)})`, bookings);
    await admin.query(`DELETE FROM outbox_messages WHERE booking_id IN (${inList(bookings)})`, bookings);
    await admin.query(`DELETE FROM booking_seats WHERE booking_id IN (${inList(bookings)})`, bookings);
    await admin.query(`DELETE FROM bookings WHERE id IN (${inList(bookings)})`, bookings);
  }
  if (reservations.length > 0) {
    await admin.query(`DELETE FROM reservations WHERE id IN (${inList(reservations)})`, reservations);
  }
  if (users.length > 0) {
    await admin.query(`DELETE FROM User WHERE id IN (${inList(users)})`, users);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Per-item error class, so a partial failure is diagnosable from the output alone. */
function classify(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as Error & { code?: string }).code;
    return code ? `${error.constructor.name}/${code}` : error.constructor.name;
  }
  return "UnknownThrow";
}

async function scalar(admin: mariadb.Connection, sql: string, params: unknown[] = []): Promise<number> {
  const rows = (await admin.query(sql, params)) as Array<{ c: bigint | number }>;
  return Number(rows[0]?.c ?? 0);
}

async function pickShowtime(admin: mariadb.Connection, needed: number): Promise<string> {
  const rows = (await admin.query(
    `SELECT st.id AS id
       FROM showtimes st
      WHERE st.status = 'SCHEDULED'
        AND st.start_time > DATE_ADD(NOW(), INTERVAL 2 HOUR)
        AND (SELECT COUNT(*) FROM showtime_seats s
              WHERE s.showtime_id = st.id AND s.status = 'AVAILABLE') >= ?
      ORDER BY st.start_time
      LIMIT 1`,
    [needed],
  )) as Array<{ id: string }>;
  if (!rows[0]) {
    throw new Error(
      `Không có showtime tương lai nào còn ≥${needed} ghế trống trong ${DATABASE}. ` +
        "Chạy provision_bench_db hoặc seed showtime trước.",
    );
  }
  return rows[0].id;
}

/** Reads free seats only — claiming them is the race's job, not the fixture's. */
async function pickSeats(admin: mariadb.Connection, showtimeId: string, needed: number): Promise<string[]> {
  const rows = (await admin.query(
    `SELECT id FROM showtime_seats
      WHERE showtime_id = ? AND status = 'AVAILABLE'
      ORDER BY seat_id
      LIMIT ?`,
    [showtimeId, needed],
  )) as Array<{ id: string }>;
  if (rows.length < needed) throw new Error(`Không đủ ${needed} ghế trống trong showtime này.`);
  return rows.map((row) => row.id);
}

async function createUser(admin: mariadb.Connection, label: string): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  await admin.query(
    `INSERT INTO User
       (id, fullName, email, phone, role, status, createdAt, updatedAt, isVerified, provider)
     VALUES (?, ?, ?, ?, 'CUSTOMER', 'ACTIVE', ?, ?, 1, 'LOCAL')`,
    [
      id,
      `Integrity ${label}`,
      `integrity-${label}-${id.slice(0, 8)}@test.local`,
      `09${id.replace(/\D/g, "").slice(0, 8)}${Math.floor(Math.random() * 10)}`.slice(0, 10),
      now,
      now,
    ],
  );
  created.userIds.push(id);
  return id;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log("==================================================================");
  console.log("🔒 DATA INTEGRITY — tranh chấp ghế, đặt đồng thời, gửi lặp");
  console.log(`   Database   : ${DATABASE}`);
  console.log(`   concurrency: ${CONCURRENCY}   rounds: ${ROUNDS}`);
  console.log(`   credentials: ${sourceUrl.hostname} (chỉ mượn, không ghi)`);
  console.log("==================================================================");

  const admin = await connect();

  const { PrismaBookingRepository } = await import(
    "../src/data-access/repositories/booking.repository.js"
  );
  const { PrismaPaymentRepository } = await import(
    "../src/data-access/repositories/payment.repository.js"
  );
  const { prisma } = await import("../src/data-access/prisma/client.js");

  const bookingRepo = new PrismaBookingRepository();
  const paymentRepo = new PrismaPaymentRepository();

  let baseline: number[] = [];
  try {
    // ---- Baseline: what already contradicts itself before this run ---------
    console.log("\n[0/6] Quét bất biến TRƯỚC khi test (baseline)...");
    baseline = await runSweeps(admin);
    const preexisting = baseline.reduce((sum, n) => sum + n, 0);
    if (preexisting === 0) {
      console.log("  ✓ database sạch — mọi vi phạm sau đây là do lần chạy này");
    } else {
      console.log(`  ⚠️ đã có sẵn ${preexisting} hàng vi phạm TRƯỚC khi chạy:`);
      SWEEPS.forEach((sweep, index) => {
        if (baseline[index]! > 0) console.log(`      ${baseline[index]} × ${sweep.label}`);
      });
      console.log("     Kết luận bên dưới so với baseline này, không phải so với 0.");
    }

    // ---- Fixture -----------------------------------------------------------
    console.log(`\n[1/6] Chuẩn bị fixture: showtime, ${CONCURRENCY} user...`);
    const showtimeId = await pickShowtime(admin, CONCURRENCY + 12);
    const users = await Promise.all(
      Array.from({ length: CONCURRENCY }, (_, i) =>
        createUser(admin, `u${i}-${Date.now().toString(36).slice(-4)}`),
      ),
    );
    console.log(`  ✓ showtime ${showtimeId.slice(0, 8)}  ·  ${users.length} user`);

    // ---- Prove the sweeps can fail ----------------------------------------
    console.log("\n[1b/6] Kiểm chứng các phép quét THẬT SỰ bắt được vi phạm...");
    const caught = await proveSweeps(admin, showtimeId);
    check(
      "mỗi invariant khi bị cố ý phá đều bị phát hiện",
      caught.every(Boolean),
      `${caught.filter(Boolean).length}/${caught.length} phép quét bắt được`,
    );

    // ---- Race 1: N users hold the same seat --------------------------------
    console.log(`\n[2/6] ${CONCURRENCY} user giữ CÙNG MỘT ghế, đồng thời — ${ROUNDS} vòng...`);
    let roundsWithSingleWinner = 0;
    let roundsWithConsistentSeat = 0;
    let nonConflictFailures = 0;
    const failureKinds = new Map<string, number>();
    const holdExpiry = new Date(Date.now() + 15 * 60 * 1000);

    for (let round = 0; round < ROUNDS; round += 1) {
      const [seatId] = await pickSeats(admin, showtimeId, 1);
      if (!seatId) throw new Error("Hết ghế trống giữa các vòng.");
      created.showtimeSeatIds.add(seatId);

      const results = await Promise.all(
        users.map(async (userId) => {
          try {
            const hold = await bookingRepo.holdSeats(
              { userId, showtimeId, showtimeSeatIds: [seatId], durationMinutes: 15 },
              holdExpiry,
            );
            return { status: "ok" as const, userId, hold };
          } catch (error) {
            return { status: "err" as const, userId, error };
          }
        }),
      );

      const winners = results.filter((r) => r.status === "ok");
      const losers = results.filter((r) => r.status === "err");
      if (winners.length === 1) roundsWithSingleWinner += 1;

      for (const loser of losers) {
        const kind = classify(loser.error);
        if (!kind.startsWith("ConflictError")) nonConflictFailures += 1;
        failureKinds.set(kind, (failureKinds.get(kind) ?? 0) + 1);
      }

      const winner = winners[0];
      if (winner) {
        created.reservationIds.push(winner.hold.reservationId);

        // The seat row must name exactly that reservation, and that holder.
        const seatState = (await admin.query(
          `SELECT s.status AS status, s.reservation_id AS resv, s.held_by_user_id AS holder,
                  (SELECT COUNT(*) FROM reservations r WHERE r.id = s.reservation_id) AS resv_exists
             FROM showtime_seats s WHERE s.id = ?`,
          [seatId],
        )) as Array<{ status: string; resv: string | null; holder: string | null; resv_exists: bigint | number }>;
        const row = seatState[0];
        if (
          row?.status === "HELD" &&
          row.resv === winner.hold.reservationId &&
          row.holder === winner.userId &&
          Number(row.resv_exists) === 1
        ) {
          roundsWithConsistentSeat += 1;
        } else {
          console.log(
            `      ⚠️ vòng ${round + 1}: ghế không khớp người thắng ` +
              `(status=${row?.status} holder=${row?.holder?.slice(0, 8) ?? "null"})`,
          );
        }
      }
      // No winner means the seat was never claimed; the next round picks another.
    }

    check(
      "mỗi vòng đúng MỘT người giữ được ghế",
      roundsWithSingleWinner === ROUNDS,
      `${roundsWithSingleWinner}/${ROUNDS} vòng`,
    );
    check(
      "ghế trỏ đúng reservation + đúng người giữ",
      roundsWithConsistentSeat === ROUNDS,
      `${roundsWithConsistentSeat}/${ROUNDS} vòng`,
    );
    check(
      "người thua nhận ConflictError, không phải 5xx/crash",
      nonConflictFailures === 0,
      failureKinds.size === 0
        ? "không có lỗi nào"
        : [...failureKinds].map(([kind, count]) => `${kind}×${count}`).join(", "),
    );

    // ---- Deterministic hold for the write-path tests -----------------------
    // A dedicated user and seat, so the tests below do not depend on who won a race.
    const [bookingSeatId] = await pickSeats(admin, showtimeId, 1);
    if (!bookingSeatId) throw new Error("Hết ghế trống cho phần kiểm tra đơn hàng.");
    created.showtimeSeatIds.add(bookingSeatId);
    const holder = users[0]!;
    const outsider = users[1]!;
    const hold = await bookingRepo.holdSeats(
      { userId: holder, showtimeId, showtimeSeatIds: [bookingSeatId], durationMinutes: 15 },
      holdExpiry,
    );
    created.reservationIds.push(hold.reservationId);

    // ---- Race 2: same hold submitted twice --------------------------------
    console.log(`\n[3/6] Gửi tạo booking HAI LẦN đồng thời trên cùng một lượt giữ...`);
    const bookingPayload = {
      reservationId: hold.reservationId,
      userId: holder,
      showtimeId,
      showtimeSeatIds: [bookingSeatId],
    };
    const bookingAttempts = await Promise.allSettled([
      bookingRepo.createWithSeats(bookingPayload, `BK-TEST-${randomUUID().slice(0, 8).toUpperCase()}`),
      bookingRepo.createWithSeats(bookingPayload, `BK-TEST-${randomUUID().slice(0, 8).toUpperCase()}`),
    ]);
    const fulfilled = bookingAttempts.filter((r) => r.status === "fulfilled");
    const bookingIds = new Set(
      fulfilled.map((r) => (r as PromiseFulfilledResult<{ id: string }>).value.id),
    );
    for (const id of bookingIds) created.bookingIds.push(id);

    const bookingRows = await scalar(admin, "SELECT COUNT(*) AS c FROM bookings WHERE reservation_id = ?", [
      hold.reservationId,
    ]);

    check(
      "gửi lặp không tạo hai booking",
      bookingIds.size === 1 && bookingRows === 1,
      `${fulfilled.length} thành công · ${bookingIds.size} id · DB có ${bookingRows}`,
    );
    check(
      "cả hai lần gọi trả về CÙNG một đơn",
      bookingIds.size === 1,
      fulfilled.length === 2
        ? "idempotent qua reservation.booking"
        : `chỉ ${fulfilled.length} lần thành công: ${bookingAttempts
            .filter((r) => r.status === "rejected")
            .map((r) => classify((r as PromiseRejectedResult).reason))
            .join(", ")}`,
    );

    const bookingId = [...bookingIds][0];
    if (!bookingId) throw new Error("Không có booking để tiếp tục.");

    // A hold is owned by one user; another must not be able to spend it.
    let outsiderRejected = false;
    let outsiderDetail = "";
    try {
      await bookingRepo.createWithSeats(
        { ...bookingPayload, userId: outsider },
        `BK-TEST-${randomUUID().slice(0, 8).toUpperCase()}`,
      );
      outsiderDetail = "ĐÃ TẠO ĐƯỢC — lỗi bảo mật";
    } catch (error) {
      outsiderRejected = classify(error).startsWith("ConflictError");
      outsiderDetail = classify(error);
    }
    check("người khác không dùng được reservation của nạn nhân", outsiderRejected, outsiderDetail);

    // ---- Race 3: idempotency keys -----------------------------------------
    console.log(`\n[4/6] Idempotency-Key: gửi lặp và hai key khác nhau...`);
    const sign = (): string => "https://sandbox.vnpayment.vn/paymentv2/vpcpay.html?txnRef=stub";
    const checkout = (key: string) =>
      paymentRepo.createOrReuseCheckout({ userId: holder, bookingId, key }, sign);

    const replayKey = `integrity-replay-${randomUUID()}`;
    const replayOne = await checkout(replayKey);
    const replayTwo = await checkout(replayKey);
    check(
      "cùng key gửi lặp trả về CÙNG một payment",
      replayOne.payment.id === replayTwo.payment.id,
      `${replayOne.payment.id.slice(0, 8)} → ${replayTwo.payment.id.slice(0, 8)}`,
    );

    const keyA = `integrity-a-${randomUUID()}`;
    const keyB = `integrity-b-${randomUUID()}`;
    const keyAttempts = await Promise.allSettled([checkout(keyA), checkout(keyB)]);
    const keyErrors = keyAttempts
      .filter((r) => r.status === "rejected")
      .map((r) => classify((r as PromiseRejectedResult).reason));

    const livePayments = await scalar(
      admin,
      "SELECT COUNT(*) AS c FROM payments WHERE booking_id = ? AND status = 'PENDING'",
      [bookingId],
    );
    check(
      "hai key khác nhau không tạo hai lần thanh toán song song",
      livePayments <= 1,
      `${livePayments} payment PENDING` +
        (keyErrors.length ? ` · ${keyAttempts.length - keyErrors.length} bị từ chối: ${keyErrors.join(", ")}` : ""),
    );

    // ---- Race 4: duplicate payment confirmation ---------------------------
    console.log(`\n[5/6] Xác nhận THANH TOÁN thành công hai lần đồng thời...`);
    const paymentRows = (await admin.query(
      `SELECT id, txn_ref, amount FROM payments
        WHERE booking_id = ? AND status = 'PENDING' AND method = 'VNPAY'
        LIMIT 1`,
      [bookingId],
    )) as Array<{ id: string; txn_ref: string; amount: string }>;
    const payment = paymentRows[0];
    if (!payment) throw new Error("Không có payment PENDING để xác nhận.");

    const confirmData = {
      txnRef: payment.txn_ref,
      amount: Number(payment.amount),
      responseCode: "00",
      transactionStatus: "00",
      transactionNo: `TXN${randomUUID().slice(0, 10).toUpperCase()}`,
    };
    const ticketCodeGenerator = (code: string, index: number): string => `${code}-${index + 1}`;

    // Distinct ticket codes per call on purpose: if the guard failed, the two calls would
    // write different codes for the same seat and the duplication would be visible instead
    // of being masked by a unique-constraint error.
    const confirmations = await Promise.allSettled([
      paymentRepo.processCallback(confirmData, ticketCodeGenerator),
      paymentRepo.processCallback(confirmData, (code, index) => `${code}-dup-${index + 1}`),
    ]);
    const newlyConfirmed = confirmations.filter(
      (r) =>
        r.status === "fulfilled" &&
        (r as PromiseFulfilledResult<{ newlyConfirmed: boolean }>).value.newlyConfirmed,
    ).length;
    const confirmErrors = confirmations
      .filter((r) => r.status === "rejected")
      .map((r) => classify((r as PromiseRejectedResult).reason));

    const seatCount = await scalar(admin, "SELECT COUNT(*) AS c FROM booking_seats WHERE booking_id = ?", [bookingId]);
    const ticketCount = await scalar(
      admin,
      "SELECT COUNT(*) AS c FROM tickets WHERE booking_id = ? AND status <> 'CANCELLED'",
      [bookingId],
    );
    const outboxCount = await scalar(admin, "SELECT COUNT(*) AS c FROM outbox_messages WHERE booking_id = ?", [
      bookingId,
    ]);
    const bookingStatus = ((
      await admin.query("SELECT status FROM bookings WHERE id = ?", [bookingId])
    ) as Array<{ status: string }>)[0]?.status;
    const seatStatuses = (await admin.query(
      `SELECT s.status AS status FROM showtime_seats s
        JOIN booking_seats bs ON bs.showtime_seat_id = s.id
       WHERE bs.booking_id = ?`,
      [bookingId],
    )) as Array<{ status: string }>;

    check(
      "gửi lặp xác nhận chỉ CONFIRM một lần",
      newlyConfirmed === 1,
      `${newlyConfirmed}/2 lần trả newlyConfirmed=true` +
        (confirmErrors.length ? ` · lỗi: ${confirmErrors.join(", ")}` : ""),
    );
    check(
      "số vé bằng số ghế — không sinh vé trùng",
      seatCount > 0 && ticketCount === seatCount,
      `${ticketCount} vé / ${seatCount} ghế`,
    );
    check("chỉ đúng một outbox message (một email)", outboxCount === 1, `${outboxCount} message`);
    check("booking chuyển CONFIRMED", bookingStatus === "CONFIRMED", `status=${bookingStatus ?? "null"}`);
    check(
      "ghế chuyển BOOKED",
      seatStatuses.length > 0 && seatStatuses.every((s) => s.status === "BOOKED"),
      seatStatuses.map((s) => s.status).join(", ") || "không có ghế",
    );

    // ---- Whole-database sweep --------------------------------------------
    console.log(`\n[6/6] Quét bất biến SAU khi test...`);
    const after = await runSweeps(admin);
    SWEEPS.forEach((sweep, index) => {
      check(sweep.label, after[index]! <= baseline[index]!, `${after[index]} (baseline ${baseline[index]})`);
    });
  } finally {
    console.log("\n🧹 Dọn dữ liệu test...");
    try {
      await cleanup(admin);
      console.log("  ✓ đã xoá dữ liệu test và trả ghế về AVAILABLE");
    } catch (error) {
      console.error("  ⚠️ Dọn dẹp thất bại:", error instanceof Error ? error.message : error);
      console.error(
        `     Dữ liệu test có thể còn trong ${DATABASE} — tìm email integrity-*@test.local và`,
      );
      console.error("     các booking/payment liên quan để xoá tay.");
    }
    await prisma.$disconnect().catch(() => {});
    await admin.end().catch(() => {});
  }

  const failed = checks.filter((item) => !item.ok);
  console.log("\n==================================================================");
  console.log(`🏁 KẾT QUẢ: ${checks.length - failed.length}/${checks.length} bất biến được giữ`);
  if (failed.length > 0) {
    for (const item of failed) console.log(`   ✗ ${item.label} — ${item.detail}`);
    console.log("==================================================================");
    throw new Error(`${failed.length} bất biến bị vi phạm`);
  }
  console.log("==================================================================");
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error("\n❌ Test thất bại:", error instanceof Error ? error.message : error);
    process.exit(1);
  });
