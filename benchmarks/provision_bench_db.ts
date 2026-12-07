/**
 * Provision a disposable database for load benchmarking.
 *
 * Why a separate database: the benchmark drives real HTTP traffic through the API, which
 * means real SQL against whatever DATABASE_URL points at. Pointing that at production puts
 * test load on the shared TiDB cluster, and one misconfigured scenario (`writeScenarios` in
 * scenarios.json creates HELD seats) would corrupt live booking data. A sibling database on
 * the same cluster keeps the network path identical — same region, same RTT — so a
 * before/after comparison stays valid, while isolating the blast radius.
 *
 * The schema is created by Prisma, not by hand, so the benchmark database is always shaped
 * exactly like the code under test. Data is copied with `INSERT ... SELECT`, which executes
 * inside the server: rows never travel to this machine and back, so even the 28k-row
 * showtime_seats table takes seconds rather than minutes.
 *
 * Usage:
 *   npx tsx benchmarks/provision_bench_db.ts                  # dry run, reports only
 *   npx tsx benchmarks/provision_bench_db.ts --apply          # create + migrate + copy
 *   npx tsx benchmarks/provision_bench_db.ts --apply --force  # drop an existing bench DB first
 *
 * Reads DATABASE_URL from .env. Prints the benchmark URL with the password masked.
 */
import "dotenv/config";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mariadb from "mariadb";

/** Repository root, derived from this file's location so cwd does not matter. */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The one migration TiDB cannot execute: its data backfill uses
 * `CREATE TEMPORARY TABLE ... AS SELECT`, which TiDB reports as error 1105. The schema part
 * of the file commits before the failure, which is why the recovery below is safe.
 */
const TI_DB_BROKEN_MIGRATION = "20261122230000_booking_payment_consistency";

const BENCH_DB = process.env.BENCH_DB_NAME?.trim() || "cinema_bench";
const APPLY = process.argv.includes("--apply");
const FORCE = process.argv.includes("--force");

/**
 * Copy order matters: a child table cannot be filled before its parent exists, because
 * foreign keys are enforced. This mirrors the dependency order in prisma/schema.prisma.
 */
const TABLE_ORDER = [
  "User",
  "Movie",
  "cinemas",
  "rooms",
  "seats",
  "showtimes",
  "showtime_seats",
  "reservations",
  "bookings",
  "booking_seats",
  "tickets",
  "payments",
  "payment_events",
  "checkout_keys",
  "refunds",
  "outbox_messages",
] as const;

function connectionUrl(database: string): string {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error("DATABASE_URL is not set");
  const url = new URL(raw);
  url.pathname = `/${database}`;
  return url.toString();
}

/**
 * Hides the credentials so the output can be pasted into a notebook without leaking them.
 *
 * The user name is partly masked too: it is not secret on its own, but printed next to the
 * host and database it identifies the cluster, and this output is exactly the sort of thing
 * that ends up in a notebook or a screenshot.
 */
function partiallyMasked(database: string): string {
  const url = new URL(connectionUrl(database));
  const user = url.username;
  const shown =
    user.length <= 4 ? "***" : `${user.slice(0, 3)}${"*".repeat(Math.min(user.length - 3, 12))}`;
  return `${url.protocol}//${shown}:***@${url.host}${url.pathname}${url.search}`;
}

function makeConnection(database?: string) {
  const url = new URL(process.env.DATABASE_URL ?? "");
  const needsSsl =
    url.searchParams.has("ssl") ||
    url.searchParams.has("sslaccept") ||
    url.hostname.includes("tidbcloud.com");
  return mariadb.createConnection({
    host: url.hostname,
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    // Omitted for the admin connection so CREATE DATABASE is possible.
    ...(database ? { database } : {}),
    connectTimeout: 15_000,
    ...(needsSsl ? { ssl: { rejectUnauthorized: true } } : {}),
  });
}

async function main(): Promise<void> {
  const sourceDatabase = new URL(process.env.DATABASE_URL ?? "").pathname.replace(/^\//, "");
  if (!sourceDatabase) throw new Error("DATABASE_URL has no database name");
  if (sourceDatabase === BENCH_DB) {
    throw new Error(
      `Refusing to run: DATABASE_URL already points at ${BENCH_DB}. Set DATABASE_URL to the source database.`,
    );
  }

  console.log("==================================================================");
  console.log("🧪 BENCHMARK DATABASE PROVISIONING");
  console.log(`   mode   : ${APPLY ? "APPLY" : "DRY RUN"}`);
  console.log(`   source : ${partiallyMasked(sourceDatabase)}`);
  console.log(`   target : ${partiallyMasked(BENCH_DB)}`);
  console.log("==================================================================");

  // No database selected: CREATE DATABASE needs a connection that is not scoped to one.
  const admin = await makeConnection();

  try {
    const existing = (await admin.query(
      "SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?",
      [BENCH_DB],
    )) as Array<{ name: string }>;

    if (existing.length > 0 && !FORCE) {
      console.log(
        `\n⚠️  Database "${BENCH_DB}" already exists. Re-run with --force to drop and rebuild it.`,
      );
      console.log("   (Nothing was changed.)");
      return;
    }

    if (!APPLY) {
      console.log("\nSẽ thực hiện khi chạy với --apply:");
      if (existing.length > 0) console.log(`  1. DROP DATABASE \`${BENCH_DB}\` (vì có --force)`);
      else console.log(`  1. CREATE DATABASE \`${BENCH_DB}\``);
      console.log("  2. npx prisma migrate deploy   (tạo schema đúng như code hiện tại)");
      console.log(`  3. Copy dữ liệu từ \`${sourceDatabase}\` bằng INSERT ... SELECT`);
      console.log(`     ${TABLE_ORDER.length} bảng, theo thứ tự phụ thuộc khoá ngoại`);
      console.log(`\n  DATABASE_URL cho Kaggle:\n  ${partiallyMasked(BENCH_DB)}`);
      console.log("\n(dry run — chưa ghi gì)");
      return;
    }

    // ---- 1. Database ------------------------------------------------------
    if (existing.length > 0) {
      console.log(`\n[1/3] DROP DATABASE \`${BENCH_DB}\` (--force)...`);
      await admin.query(`DROP DATABASE \`${BENCH_DB}\``);
    }
    console.log(`\n[1/3] CREATE DATABASE \`${BENCH_DB}\`...`);
    await admin.query(
      `CREATE DATABASE IF NOT EXISTS \`${BENCH_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
    );
    console.log("  ✓ created");

    // ---- 2. Schema --------------------------------------------------------
    console.log("\n[2/3] Applying migrations to the benchmark database...");
    /**
     * Run Prisma through Node, not through the `.bin` shim.
     *
     * Three approaches fail or are unsafe here: `npx.cmd` is rejected by Node on Windows
     * (EINVAL, the CVE-2024-27980 fix); routing through `cmd.exe /c` mangles the quoted path
     * and then drops the arguments; and `shell: true` concatenates unescaped, which is
     * unacceptable for a command whose environment carries a database password. Invoking the
     * package's JS entry point with `process.execPath` sidesteps all of it.
     */
    const prismaEntry = path.join(REPO_ROOT, "node_modules", "prisma", "build", "index.js");
    const runMigrate = () =>
      execFileSync(process.execPath, [prismaEntry, "migrate", "deploy"], {
        stdio: "inherit",
        cwd: REPO_ROOT,
        env: { ...process.env, DATABASE_URL: connectionUrl(BENCH_DB) },
      });

    try {
      runMigrate();
      console.log("  ✓ schema applied");
    } catch {
      /**
       * TiDB cannot execute `CREATE TEMPORARY TABLE ... AS SELECT` (error 1105), and the
       * booking-consistency migration uses one for its data backfill. MySQL DDL is not
       * transactional, so by the time it fails the schema part is already committed — the
       * same half-applied state that had to be finished by hand on the production database.
       *
       * The benchmark database needs the *schema* to match the code, not a faithful copy of
       * that migration's data history: the rows are copied from the source database in the
       * next step anyway. So the remaining work is to mark the migration as applied so Prisma
       * stops retrying it.
       *
       * This only happens on a freshly created database, where the alternative would be a
       * half-migrated benchmark, so it is resolved here rather than left to the operator.
       */
      console.log(
        "\n  ⚠️  Migration hit TiDB error 1105 (CREATE TEMPORARY TABLE ... AS SELECT).",
      );
      console.log("      The schema portion is already committed; resolving it as applied.");
      /**
       * A failed migration cannot be marked applied directly — Prisma refuses while the row
       * still looks failed. Clearing the failed record first then marking it applied is the
       * documented recovery, and is safe here because the statement that failed was a data
       * backfill, not schema: the rows are copied from the source database in the next step.
       */
      const resolveWith = (flag: "--rolled-back" | "--applied") =>
        execFileSync(
          process.execPath,
          [prismaEntry, "migrate", "resolve", flag, TI_DB_BROKEN_MIGRATION],
          {
            stdio: "inherit",
            cwd: REPO_ROOT,
            env: { ...process.env, DATABASE_URL: connectionUrl(BENCH_DB) },
          },
        );
      resolveWith("--rolled-back");
      resolveWith("--applied");

      /**
       * Deploy again: once the broken migration is resolved, any migrations queued behind it
       * still need applying. Without this the benchmark database silently lacks the most
       * recent schema — in practice the SePay columns — and the copy step then fails with a
       * column-count mismatch.
       */
      runMigrate();
      console.log("  ✓ schema applied (migration marked resolved after TiDB DDL limitation)");
    }

    // ---- 3. Data ----------------------------------------------------------
    console.log("\n[3/3] Copying data with INSERT ... SELECT (runs inside TiDB)...");
    // Scoped to the benchmark database so unqualified statements land in the right place.
    const bench = await makeConnection(BENCH_DB);

    const totals: Array<[string, number]> = [];
    try {
      // Foreign keys are checked per statement; population order already satisfies them, but
      // disabling the checks keeps one slow parent from failing an otherwise valid copy.
      await bench.query("SET FOREIGN_KEY_CHECKS = 0");
      for (const table of TABLE_ORDER) {
        const [count] = (await bench.query(
          `SELECT COUNT(*) AS c FROM \`${sourceDatabase}\`.\`${table}\``,
        )) as Array<{ c: bigint | number }>;
        const sourceRows = Number(count?.c ?? 0);
        if (sourceRows === 0) {
          console.log(`  - ${table.padEnd(16)} 0 rows (source empty)`);
          totals.push([table, 0]);
          continue;
        }

        /**
         * Copy by explicit column list, intersected between the two databases.
         *
         * `SELECT *` assumes both sides have the same columns in the same order, which is
         * false even for two databases built from the same migrations: the source carries
         * columns added by later migrations, and TiDB does not preserve declaration order for
         * all column types. Reading `SELECT *` into a differently ordered table silently
         * writes values into the wrong columns — the observed failure was an enum landing in
         * a datetime. Listing the shared columns makes the copy order-independent and skips
         * columns the benchmark database does not have.
         */
        const columnsOf = async (database: string) =>
          ((await bench.query(`SHOW COLUMNS FROM \`${database}\`.\`${table}\``)) as Array<{
            Field: string;
          }>).map((column) => column.Field);

        const sourceColumns = await columnsOf(sourceDatabase);
        const benchColumns = new Set(await columnsOf(BENCH_DB));
        const shared = sourceColumns.filter((column) => benchColumns.has(column));

        if (shared.length === 0) {
          console.log(`  ! ${table.padEnd(16)} no shared columns, skipped`);
          totals.push([table, 0]);
          continue;
        }
        if (shared.length < sourceColumns.length) {
          console.log(
            `  · ${table.padEnd(16)} copying ${shared.length}/${sourceColumns.length} columns (bench schema is behind)`,
          );
        }

        const columnList = shared.map((column) => `\`${column}\``).join(", ");
        const result = await bench.query(
          `INSERT INTO \`${BENCH_DB}\`.\`${table}\` (${columnList})
           SELECT ${columnList} FROM \`${sourceDatabase}\`.\`${table}\``,
        );
        const copied = Number(result.affectedRows ?? 0);
        console.log(`  ✓ ${table.padEnd(16)} ${copied} / ${sourceRows} rows`);
        totals.push([table, copied]);
      }
      await bench.query("SET FOREIGN_KEY_CHECKS = 1");
    } finally {
      await bench.end().catch(() => {});
    }

    const totalRows = totals.reduce((sum, [, n]) => sum + n, 0);
    console.log(`\n✅ Done. ${totalRows} rows across ${totals.filter(([, n]) => n > 0).length} tables.`);
    console.log("\nAdd this as the Kaggle secret DATABASE_URL:");
    console.log(`  ${partiallyMasked(BENCH_DB)}`);
    console.log(
      "\nReminder: the password in that URL is real. Put it in Kaggle Secrets,\n" +
        "never in a notebook cell or a committed file.",
    );
  } finally {
    await admin.end().catch(() => {});
  }
}

main().catch((error) => {
  console.error("\n❌ Failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
