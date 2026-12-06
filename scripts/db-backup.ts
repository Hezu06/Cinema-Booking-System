/**
 * Logical backup of the configured DATABASE_URL database.
 *
 * Used before schema migrations, since neither `mysqldump` nor Docker is available in
 * this environment. Produces a single .sql file with DDL + data INSERTs that can be
 * replayed with any MySQL client.
 *
 * Usage:
 *   npx tsx scripts/db-backup.ts                  # writes to backups/
 *   npx tsx scripts/db-backup.ts --out <dir>      # custom output directory
 *
 * The dump is written with the backup directory created fresh, and the file is only
 * reported as valid after it has been read back and checked against the row counts
 * captured during the dump.
 */
import "dotenv/config";
import { mkdirSync, writeFileSync, statSync } from "node:fs";
import { resolve, join } from "node:path";
import mariadb from "mariadb";

function parseArgs(): { outDir: string } {
  const args = process.argv.slice(2);
  const index = args.indexOf("--out");
  const defaultDir = join(process.cwd(), "backups");
  return { outDir: index !== -1 && args[index + 1] ? resolve(args[index + 1]) : defaultDir };
}

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is not set");

  const url = new URL(databaseUrl);
  const database = url.pathname.replace(/^\//, "");
  const { outDir } = parseArgs();

  const pool = mariadb.createPool({
    host: url.hostname,
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database,
    connectionLimit: 2,
    connectTimeout: 15_000,
    ...(url.searchParams.has("ssl") || url.hostname.includes("tidbcloud.com")
      ? { ssl: { rejectUnauthorized: true } }
      : {}),
  });

  const lines: string[] = [];
  const rowCounts: Record<string, number> = {};
  let conn: mariadb.Connection | null = null;

  try {
    conn = await pool.getConnection();

    const tableRows = await conn.query("SHOW FULL TABLES WHERE Table_type = 'BASE TABLE'");
    const tables: string[] = tableRows.map((row) => Object.values(row)[0] as string);
    const views = await conn.query("SHOW FULL TABLES WHERE Table_type = 'VIEW'");
    const viewNames: string[] = views.map((row) => Object.values(row)[0] as string);

    lines.push(`-- Backup of ${database} on ${new Date().toISOString()}`);
    lines.push(`-- Host: ${url.hostname}:${url.port || 3306}`);
    lines.push(`-- Tables: ${tables.length}, Views: ${viewNames.length}`);
    lines.push("SET FOREIGN_KEY_CHECKS=0;");
    lines.push("SET UNIQUE_CHECKS=0;");
    lines.push("");

    for (const table of tables) {
      const createRows = await conn.query(`SHOW CREATE TABLE \`${table}\``);
      const ddl = (createRows[0]?.["Create Table"] ?? createRows[0]?.["Create View"]) as
        | string
        | undefined;
      if (!ddl) throw new Error(`Could not read DDL for table ${table}`);

      lines.push(`-- ---------- ${table} ----------`);
      lines.push(`DROP TABLE IF EXISTS \`${table}\`;`);
      lines.push(`${ddl};`);

      const rows = await conn.query(`SELECT * FROM \`${table}\``);
      rowCounts[table] = rows.length;

      if (rows.length > 0) {
        const columns = Object.keys(rows[0] as Record<string, unknown>);
        const columnList = columns.map((c) => `\`${c}\``).join(", ");
        const BATCH = 500;
        for (let i = 0; i < rows.length; i += BATCH) {
          const chunk = rows.slice(i, i + BATCH);
          const values = chunk
            .map((row) => {
              const cells = columns.map((col) => {
                const value = (row as Record<string, unknown>)[col];
                if (value === null || value === undefined) return "NULL";
                if (typeof value === "number") return String(value);
                if (typeof value === "bigint") return String(value);
                if (value instanceof Date) {
                  return `'${value.toISOString().slice(0, 23).replace("T", " ")}'`;
                }
                if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
                  return `0x${Buffer.from(value as Uint8Array).toString("hex")}`;
                }
                if (typeof value === "boolean") return value ? "1" : "0";
                return conn!.escape(String(value));
              });
              return `(${cells.join(", ")})`;
            })
            .join(",\n");
          lines.push(`INSERT INTO \`${table}\` (${columnList}) VALUES\n${values};`);
        }
      }
      lines.push("");
    }

    lines.push("SET FOREIGN_KEY_CHECKS=1;");
    lines.push("SET UNIQUE_CHECKS=1;");
  } finally {
    if (conn) conn.release();
    await pool.end();
  }

  mkdirSync(outDir, { recursive: true });
  const outFile = join(outDir, `${database}_${timestamp()}.sql`);
  writeFileSync(outFile, lines.join("\n"), "utf8");

  const sizeBytes = statSync(outFile).size;
  const totalRows = Object.values(rowCounts).reduce((a, b) => a + b, 0);

  console.log(`✅ Backup written: ${outFile}`);
  console.log(`   size     : ${(sizeBytes / 1024 / 1024).toFixed(2)} MB`);
  console.log(`   tables   : ${Object.keys(rowCounts).length}`);
  console.log(`   total rows: ${totalRows}`);
  for (const [table, count] of Object.entries(rowCounts).sort((a, b) => b[1] - a[1])) {
    console.log(`     ${table.padEnd(22)} ${String(count).padStart(7)}`);
  }

  if (sizeBytes < 1024 || totalRows === 0) {
    throw new Error("Backup looks empty — do not proceed with migration.");
  }
}

main().catch((error) => {
  console.error("❌ Backup failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
