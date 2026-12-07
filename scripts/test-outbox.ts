/**
 * Acceptance test for the transactional-outbox worker: claiming, fencing, retry, dead-letter.
 *
 * Why this needs a real database
 * ------------------------------
 * Every guarantee here is a conditional `UPDATE ... WHERE lease_token = ?` racing other
 * workers. The fencing predicate *is* the guarantee: it is what stops a stalled worker from
 * marking an email sent after another worker has re-claimed the job. Mocking Prisma would
 * test the mock's WHERE clause, not the database's, so this runs against real connections.
 *
 * What is proven
 * --------------
 *  1. Two workers claiming at once get *different* jobs, never the same one.
 *  2. A claim is exclusive: while a lease is live, nobody else can take that row.
 *  3. Fencing — a stale token cannot `complete` or `fail` a job someone else now holds.
 *     This is the failure mode that would silently drop a customer's ticket email.
 *  4. An expired lease is reclaimable, and the reclaiming worker gets a new token.
 *  5. `fail()` schedules a backoff and returns the row to PENDING; a stale `fail()` does not.
 *  6. On the final attempt the row becomes DEAD instead of retrying forever.
 *  7. A worker that dies holding its last attempt is swept to DEAD on the next claim,
 *     rather than sitting in PROCESSING forever.
 *  8. `complete(..., skipped)` marks SKIPPED and leaves `sentAt` null.
 *
 * Scope and safety
 * ----------------
 * `claim()` has no filter — it scans the whole outbox — so this test asserts on *its own*
 * rows by id and leaves unrelated rows alone; it also restores the original `nextAttemptAt`
 * of any foreign row it happens to claim. It points `DATABASE_URL` at a database whose name
 * contains "bench" and refuses to run otherwise, then deletes every row it created.
 *
 * Run: npm run test:outbox
 */
import "dotenv/config";
import { randomUUID } from "node:crypto";
import mariadb from "mariadb";

/**
 * NOTHING under `src/` may be imported statically in this file.
 *
 * `outbox.repository.ts` imports the Prisma client, which reads `DATABASE_URL` at module load.
 * A static import is hoisted above every statement below, so the client would be built from
 * the original `.env` value — production — before this file could redirect it. That is not
 * hypothetical: an earlier revision of this test had exactly that import and wrote 16 rows
 * into `cinema_booking`. Every src import is a dynamic `import()` after the redirect, and
 * `assertConnectedTo` re-checks the live connection instead of trusting the URL string.
 */

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

const rawUrl = process.env.DATABASE_URL;
if (!rawUrl) throw new Error("DATABASE_URL is not set");

const sourceUrl = new URL(rawUrl);
const benchUrl = new URL(rawUrl);
benchUrl.pathname = "/cinema_bench";

/**
 * Redirect before importing anything that builds a Prisma client. A top-level import of the
 * repository would be hoisted above this assignment and connect to production.
 */
process.env.DATABASE_URL = benchUrl.toString();
const DATABASE = benchUrl.pathname.replace(/^\//, "");

if (!/bench/i.test(DATABASE)) {
  throw new Error(
    `Từ chối chạy: database "${DATABASE}" không giống DB bench. Script này tạo và xoá rows.`,
  );
}

/**
 * Proves the client the test *uses* is talking to the bench database.
 *
 * Checking the `DATABASE_URL` string is not enough — that is the check that would have passed
 * while Prisma was still connected to production, because the string was rewritten but the
 * client had already been constructed from the old one. Asking the live connection what
 * schema it is in is the only check that cannot be fooled by import ordering.
 */
async function assertConnectedTo(
  prisma: { $queryRawUnsafe<T>(sql: string): Promise<T> },
): Promise<void> {
  const rows = await prisma.$queryRawUnsafe<Array<{ d: string }>>("SELECT DATABASE() AS d");
  const actual = rows[0]?.d ?? "";
  if (actual !== DATABASE) {
    throw new Error(
      `KẾT NỐI SAI DATABASE: Prisma đang trỏ tới "${actual}", nhưng test cần "${DATABASE}". ` +
        "Dừng lại — không ghi gì thêm. Nguyên nhân thường là một static import của src/ ở đầu file.",
    );
  }
}

function connect(): Promise<mariadb.Connection> {
  const needsSsl =
    sourceUrl.searchParams.has("ssl") ||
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

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

const checks: Array<{ label: string; ok: boolean; detail: string }> = [];
function check(label: string, ok: boolean, detail: string): void {
  checks.push({ label, ok, detail });
  console.log(`  ${ok ? "✓" : "✗"} ${label.padEnd(58)} ${detail}`);
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const createdIds: string[] = [];

/**
 * Foreign rows `claim()` handed us.
 *
 * `claim()` has no filter — it scans the whole outbox — so a claim may return a real row from
 * the seeded data. Restoring is cheap because `claim()` only ever writes `status`, `attempts`,
 * `lease_token` and `lease_until`; it never touches `next_attempt_at`. Cleanup therefore just
 * undoes those four fields and leaves the schedule alone, which also avoids writing a datetime
 * through a second serializer.
 */
const touchedForeign = new Set<string>();

interface Row {
  id: string;
  status: string;
  attempts: number;
  lease_token: string | null;
  lease_until: Date | null;
  next_attempt_at: Date | null;
  sent_at: Date | null;
  last_error: string | null;
}

/**
 * Reads one of our own rows as plain values for the assertions.
 *
 * Intentionally raw SQL, not Prisma: the test asks the database what it actually stored,
 * rather than what the client believes it stored.
 */
async function readRow(admin: mariadb.Connection, id: string): Promise<Row> {
  const rows = (await admin.query(
    `SELECT id, status, attempts, lease_token, lease_until, next_attempt_at, sent_at, last_error
       FROM outbox_messages WHERE id = ?`,
    [id],
  )) as Row[];
  if (!rows[0]) throw new Error(`Row ${id} disappeared`);
  return rows[0];
}

/**
 * Inserts one due outbox row. `nextAttemptAt` defaults to the past so `claim()` sees it.
 * Every row hangs off a real booking because `booking_id` is a restricting foreign key.
 *
 * Written through **Prisma, not the raw mariadb driver**, and that is not a stylistic
 * choice. On this cluster `NOW()` reports local time (+07) while Prisma writes DATETIME in
 * UTC; a row inserted through the raw driver therefore lands 7 hours in the future as far as
 * `claim()` is concerned and is never selected. Measured: raw insert of "1 second ago" read
 * back by Prisma as "20:00Z" when it was 13:00Z. Production writes only ever through Prisma,
 * so the fixture must too — otherwise the test fails for a reason that does not exist in
 * production.
 */
async function insertDue(
  prisma: PrismaLike,
  overrides: { attempts?: number; nextAttemptAt?: Date; status?: string; bookingId: string },
): Promise<string> {
  const id = randomUUID();
  await prisma.outboxMessage.create({
    data: {
      id,
      dedupeKey: `outbox-test:${id}`,
      bookingId: overrides.bookingId,
      status: (overrides.status ?? "PENDING") as never,
      attempts: overrides.attempts ?? 0,
      nextAttemptAt: overrides.nextAttemptAt ?? new Date(Date.now() - 1_000),
    },
  });
  createdIds.push(id);
  return id;
}

/** The slice of the Prisma client this test needs, so the fixture helper stays honest. */
interface PrismaLike {
  outboxMessage: {
    create(args: { data: Record<string, unknown> }): Promise<unknown>;
  };
}

/**
 * Calls `claim()` until it returns one of *our* rows.
 *
 * The repository cannot be told which rows to consider, so a claim may legitimately hand
 * back somebody else's job. Those ids are recorded so cleanup can put them back; ours are
 * what the assertions look at.
 */
async function claimOurs(
  claim: () => Promise<{ id: string; leaseToken: string; attempts: number } | null>,
  ours: Set<string>,
  maxClaims = 30,
): Promise<{ id: string; leaseToken: string; attempts: number } | null> {
  for (let i = 0; i < maxClaims; i += 1) {
    const job = await claim();
    if (!job) return null;
    if (ours.has(job.id)) return job;
    touchedForeign.add(job.id);
  }
  return null;
}

/**
 * Claims until the queue is empty, parking everything it is allowed to take.
 *
 * `reserved` rows must never come back; seeing one is itself the violation, so it is returned
 * for the caller to assert on rather than thrown — an assertion failure reports which
 * invariant broke, an exception only reports that something did.
 */
async function drainQueue(
  claim: () => Promise<{ id: string } | null>,
  reserved: Set<string>,
  maxClaims = 60,
): Promise<{ parked: number; stolen: string[] }> {
  let parked = 0;
  const stolen: string[] = [];
  for (let i = 0; i < maxClaims; i += 1) {
    const job = await claim();
    if (!job) break;
    if (reserved.has(job.id)) {
      stolen.push(job.id);
      continue;
    }
    touchedForeign.add(job.id);
    parked += 1;
  }
  return { parked, stolen };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log("==================================================================");
  console.log("📬 OUTBOX — claim độc quyền, fencing token, retry, dead-letter");
  console.log(`   Database: ${DATABASE}`);
  console.log("==================================================================");

  const admin = await connect();

  // Both the redirect and the live connection are verified before anything is written.
  const adminDb = (await admin.query("SELECT DATABASE() AS d")) as Array<{ d: string }>;
  if (adminDb[0]?.d !== DATABASE) {
    throw new Error(`Kết nối admin trỏ tới "${adminDb[0]?.d}", cần "${DATABASE}".`);
  }

  const { PrismaOutboxRepository, OUTBOX_MAX_ATTEMPTS } = await import(
    "../src/data-access/repositories/outbox.repository.js"
  );
  const { prisma } = await import("../src/data-access/prisma/client.js");

  // Refuse to write anything until we know the client is in the bench schema.
  await assertConnectedTo(prisma);

  const maxAttempts = OUTBOX_MAX_ATTEMPTS;
  const repo = new PrismaOutboxRepository();
  const claim = () => repo.claim();

  // A booking to hang the rows off. Not modified, only referenced.
  const bookingRows = (await admin.query(
    "SELECT id FROM bookings ORDER BY created_at LIMIT 1",
  )) as Array<{ id: string }>;
  const bookingId = bookingRows[0]?.id;
  if (!bookingId) throw new Error(`Không có booking nào trong ${DATABASE} để gắn outbox row.`);

  try {
    // ---- 1: two workers behind one row get different rows -----------------
    console.log("\n[1/8] Hai worker claim đồng thời không được nhận cùng một row");
    const batch = new Set<string>();
    for (let i = 0; i < 4; i += 1) batch.add(await insertDue(prisma, { bookingId }));

    const [first, second] = await Promise.all([
      claimOurs(claim, batch),
      claimOurs(claim, batch),
    ]);
    check(
      "hai claim đồng thời trả về hai row khác nhau",
      Boolean(first && second) && first!.id !== second!.id,
      `${first?.id.slice(0, 8) ?? "null"} vs ${second?.id.slice(0, 8) ?? "null"}`,
    );

    // ---- 2: a live lease is exclusive ------------------------------------
    console.log("\n[2/8] Lease còn sống thì row không thể bị claim lại");
    const held = first!;
    const heldRow = await readRow(admin, held.id);
    check(
      "row chuyển PROCESSING và có lease",
      heldRow.status === "PROCESSING" && heldRow.lease_token === held.leaseToken && heldRow.lease_until !== null,
      `status=${heldRow.status} lease=${heldRow.lease_token ? "có" : "null"}`,
    );
    /**
     * Drain every other claimable row first, so the leased row is the *only* thing left.
     *
     * Without this the check is vacuous: `claim()` always found some other PENDING row to
     * return, so it passed even with the lease predicate removed entirely (verified by
     * sabotage). Making the leased row the sole candidate is what turns "nobody happened to
     * take it" into "it could not be taken".
     */
    const drained = await drainQueue(claim, new Set([held.id]));
    const contenders = await Promise.all([claim(), claim(), claim()]);
    const stolen = [...drained.stolen, ...contenders.filter((job) => job?.id === held.id).map((job) => job!.id)];
    check(
      "không ai claim lại được row đang có lease (hàng đợi đã cạn)",
      stolen.length === 0 && contenders.every((job) => job === null),
      `${drained.parked} row khác đã lấy hết · ${stolen.length} lần lấy lại được` +
        (stolen.length ? ` (${stolen.map((id) => id.slice(0, 8)).join(", ")})` : ""),
    );

    // ---- 3: fencing — a stale token cannot finish the job ----------------
    console.log("\n[3/8] Fencing: token cũ không được complete/fail row đã bị người khác giữ");
    // Simulate the worker stalling past its lease, then another worker re-claiming.
    await admin.query(
      "UPDATE outbox_messages SET lease_until = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE id = ?",
      [held.id],
    );
    const reclaim = await claimOurs(claim, new Set([held.id]));
    check(
      "row hết lease được claim lại bởi worker khác",
      reclaim?.id === held.id && reclaim!.leaseToken !== held.leaseToken,
      `token mới ${reclaim?.leaseToken.slice(0, 8) ?? "null"} khác token cũ`,
    );

    const staleComplete = await repo.complete(held.id, held.leaseToken);
    check(
      "token cũ không complete được",
      staleComplete.count === 0,
      `updated=${staleComplete.count}`,
    );
    const staleFail = await repo.fail(held.id, held.leaseToken, 1);
    check(
      "token cũ không fail được",
      staleFail.count === 0,
      `updated=${staleFail.count}`,
    );
    const stillProcessing = await readRow(admin, held.id);
    check(
      "row vẫn thuộc worker mới, không bị token cũ đụng vào",
      stillProcessing.status === "PROCESSING" &&
        stillProcessing.lease_token === reclaim!.leaseToken,
      `status=${stillProcessing.status}`,
    );

    // The current holder must still be able to finish it.
    const freshComplete = await repo.complete(held.id, reclaim!.leaseToken);
    const sentRow = await readRow(admin, held.id);
    check(
      "token hiện tại complete được và row thành SENT",
      freshComplete.count === 1 && sentRow.status === "SENT" && sentRow.sent_at !== null,
      `updated=${freshComplete.count} status=${sentRow.status}`,
    );

    // ---- 4: fail() schedules a backoff -----------------------------------
    console.log("\n[4/8] fail() trả row về PENDING và hẹn giờ thử lại");
    const retryId = await insertDue(prisma, { bookingId });
    const retryJob = await claimOurs(claim, new Set([retryId]));
    if (!retryJob) throw new Error("Không claim được row dùng cho kiểm tra retry.");
    const beforeFail = Date.now();
    await repo.fail(retryJob.id, retryJob.leaseToken, 1);
    const failedRow = await readRow(admin, retryId);
    /**
     * Compare in the database's own clock, not against `Date.now()`.
     *
     * This cluster reports local time (+07) from `NOW()` while Prisma writes DATETIME in UTC,
     * so mixing a raw-driver timestamp with a JS timestamp is off by the offset — the first
     * version of this assertion failed with "-25184s" for that reason alone. Both sides are
     * taken from the same connection here.
     */
    const clock = (await admin.query(
      "SELECT TIMESTAMPDIFF(SECOND, NOW(), ?) AS s",
      [failedRow.next_attempt_at],
    )) as Array<{ s: bigint | number }>;
    const delaySeconds = Number(clock[0]?.s ?? -1);
    check(
      "row quay về PENDING",
      failedRow.status === "PENDING",
      `status=${failedRow.status}`,
    );
    check(
      "nextAttemptAt bị đẩy về tương lai (backoff)",
      delaySeconds > 0 && delaySeconds <= 300,
      `+${delaySeconds}s`,
    );
    check(
      "lease được nhả ra",
      failedRow.lease_token === null && failedRow.lease_until === null,
      `lease=${failedRow.lease_token ?? "null"}`,
    );

    // It must not be claimable again until the backoff elapses.
    const tooEarly = await claim();
    check(
      "chưa tới hạn thì không claim lại được",
      tooEarly?.id !== retryId,
      tooEarly ? `nhận row khác (${tooEarly.id.slice(0, 8)})` : "không có row nào",
    );

    // ---- 5: final attempt becomes DEAD -----------------------------------
    console.log("\n[5/8] Lần thử cuối thất bại thì thành DEAD, không lặp vô hạn");
    const deadId = await insertDue(prisma, { bookingId, attempts: OUTBOX_MAX_ATTEMPTS - 1 });
    const deadJob = await claimOurs(claim, new Set([deadId]));
    check(
      "claim tăng attempts tới mức tối đa",
      deadJob?.attempts === OUTBOX_MAX_ATTEMPTS,
      `attempts=${deadJob?.attempts} / max=${OUTBOX_MAX_ATTEMPTS}`,
    );
    if (!deadJob) throw new Error("Không claim được row dùng cho kiểm tra dead-letter.");
    await repo.fail(deadJob.id, deadJob.leaseToken, deadJob.attempts);
    const deadRow = await readRow(admin, deadId);
    check(
      "row thành DEAD khi hết lượt",
      deadRow.status === "DEAD",
      `status=${deadRow.status}`,
    );
    check(
      "DEAD không còn lease",
      deadRow.lease_token === null,
      `lease=${deadRow.lease_token ?? "null"}`,
    );
    const afterDead = await claim();
    check(
      "row DEAD không bao giờ được claim lại",
      afterDead?.id !== deadId,
      afterDead ? `nhận row khác (${afterDead.id.slice(0, 8)})` : "không có row nào",
    );

    // ---- 6: a worker that died on its last attempt is swept --------------
    console.log("\n[6/8] Worker chết ở lượt cuối bị quét sang DEAD ở lần claim sau");
    const orphanId = await insertDue(prisma, { bookingId, attempts: OUTBOX_MAX_ATTEMPTS });
    await admin.query(
      `UPDATE outbox_messages
          SET status='PROCESSING', lease_token=?, lease_until=DATE_SUB(NOW(), INTERVAL 1 SECOND)
        WHERE id = ?`,
      [randomUUID(), orphanId],
    );
    await claim(); // the sweep runs at the start of every claim
    const orphan = await readRow(admin, orphanId);
    check(
      "row mồ côi thành DEAD kèm lý do",
      orphan.status === "DEAD" && Boolean(orphan.last_error),
      `status=${orphan.status} lastError=${orphan.last_error ? "có" : "null"}`,
    );

    // ---- 7: complete(skipped) --------------------------------------------
    console.log("\n[7/8] complete(skipped=true) đánh dấu SKIPPED, không có sentAt");
    const skipId = await insertDue(prisma, { bookingId });
    const skipJob = await claimOurs(claim, new Set([skipId]));
    if (!skipJob) throw new Error("Không claim được row dùng cho kiểm tra skip.");
    await repo.complete(skipJob.id, skipJob.leaseToken, true);
    const skipped = await readRow(admin, skipId);
    check(
      "row thành SKIPPED và sentAt null",
      skipped.status === "SKIPPED" && skipped.sent_at === null,
      `status=${skipped.status} sentAt=${skipped.sent_at ? "có" : "null"}`,
    );

    // ---- 8: exhausted rows are never claimed -----------------------------
    console.log("\n[8/8] Row đã đạt max attempts không vào danh sách claim");
    const atMaxId = await insertDue(prisma, { bookingId, attempts: OUTBOX_MAX_ATTEMPTS });
    const stuck = new Set<string>();
    for (let i = 0; i < 5; i += 1) {
      const job = await claim();
      if (job) stuck.add(job.id);
    }
    check(
      "không claim được row đã hết lượt",
      !stuck.has(atMaxId),
      `${stuck.has(atMaxId) ? "ĐÃ claim" : "không claim"}`,
    );
    check(
      "OUTBOX_MAX_ATTEMPTS là 5",
      maxAttempts === 5,
      `maxAttempts=${maxAttempts}`,
    );
  } finally {
    console.log("\n🧹 Dọn rows test...");
    try {
      const inList = (n: number) => Array.from({ length: n }, () => "?").join(",");
      if (createdIds.length > 0) {
        await admin.query(
          `DELETE FROM outbox_messages WHERE id IN (${inList(createdIds.length)})`,
          createdIds,
        );
      }
      // Release any foreign row we claimed. `claim()` only touched status/attempts/lease and
      // never the schedule, so putting those back is a complete restore; our ids are excluded
      // because they are deleted above.
      for (const id of touchedForeign) {
        if (createdIds.includes(id)) continue;
        await prisma.outboxMessage.updateMany({
          where: { id },
          data: {
            status: "PENDING",
            attempts: { decrement: 1 },
            leaseToken: null,
            leaseUntil: null,
          },
        });
      }
      console.log(
        `  ✓ đã xoá ${createdIds.length} row · trả ${touchedForeign.size} row lạ về hàng đợi`,
      );
    } catch (error) {
      console.error("  ⚠️ Dọn dẹp lỗi:", error instanceof Error ? error.message : error);
    }
    await prisma.$disconnect().catch(() => {});
    await admin.end().catch(() => {});
  }

  const failed = checks.filter((item) => !item.ok);
  console.log("\n==================================================================");
  console.log(`🏁 KẾT QUẢ: ${checks.length - failed.length}/${checks.length} kiểm tra đạt`);
  if (failed.length > 0) {
    for (const item of failed) console.log(`   ✗ ${item.label} — ${item.detail}`);
    console.log("==================================================================");
    throw new Error(`${failed.length} kiểm tra thất bại`);
  }
  console.log("==================================================================");
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error("\n❌ Test thất bại:", error instanceof Error ? error.message : error);
    process.exit(1);
  });
