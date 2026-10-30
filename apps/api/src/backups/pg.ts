import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * The PostgreSQL client tools (pg_dump, pg_restore, psql; `postgresql16-client` in the image). They are started
 * without a shell and get the connection from PG* variables, so the password is never on a command line.
 */

export const API_ROOT = join(__dirname, "..", "..");
const MIGRATIONS_DIR = join(API_ROOT, "prisma", "migrations");

/** Connection variables for the client tools, from a Prisma DATABASE_URL (its `?schema=` is Prisma's own and ignored). */
export function pgEnv(databaseUrl: string): NodeJS.ProcessEnv {
  const u = new URL(databaseUrl);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    PGHOST: u.hostname,
    PGPORT: u.port || "5432",
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
    PGDATABASE: decodeURIComponent(u.pathname.slice(1)),
    PGCONNECT_TIMEOUT: "15",
  };
  const ssl = u.searchParams.get("sslmode");
  if (ssl) env.PGSSLMODE = ssl;
  return env;
}

interface Run {
  stdout: Buffer;
  stderr: string;
}

/** The most of a tool's output kept in memory: a crafted dump must not make the server buffer gigabytes. */
const MAX_STDOUT = 16 * 1024 * 1024;

/** Runs a tool to completion. A non-zero exit throws with the tool's last error line (never the environment). */
function run(cmd: string, args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<Run> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { env, signal, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let size = 0;
    let err = "";
    p.stdout.on("data", (d: Buffer) => {
      if ((size += d.length) <= MAX_STDOUT) return out.push(d);
      p.kill();
    });
    p.stderr.on("data", (d: Buffer) => (err = (err + d.toString()).slice(-4000)));
    p.on("error", (e: NodeJS.ErrnoException) => reject(new Error(e.code === "ENOENT" ? `${cmd} is not installed on the server` : e.name === "AbortError" ? `${cmd} took too long and was stopped` : e.message)));
    p.on("close", (code) => {
      if (size > MAX_STDOUT) reject(new Error(`${cmd} printed more than ${MAX_STDOUT} bytes`));
      else if (code === 0) resolve({ stdout: Buffer.concat(out), stderr: err });
      else reject(new Error(`${cmd} failed: ${lastLine(err) || `exit ${code}`}`));
    });
  });
}

const lastLine = (s: string) => s.trim().split("\n").filter((l) => !l.startsWith("NOTICE") && !l.startsWith("DETAIL")).pop()?.slice(0, 300) ?? "";

/** A custom-format dump of the whole database: compressed, and restorable table by table. */
export async function dump(databaseUrl: string, file: string, signal?: AbortSignal): Promise<void> {
  await run("pg_dump", ["--format=custom", "--no-owner", "--no-privileges", "--file", file], pgEnv(databaseUrl), signal);
}

/** Reads the dump's table of contents, which fails on a damaged or truncated file. */
export async function verify(file: string, signal?: AbortSignal): Promise<void> {
  await run("pg_restore", ["--list", file], { PATH: process.env.PATH }, signal);
}

/** One table's rows from a dump as COPY text, without touching any database. */
async function tableRows(file: string, table: string, signal?: AbortSignal): Promise<{ columns: string[]; rows: string[][] }> {
  const { stdout } = await run("pg_restore", ["--data-only", "--table", table, "--file", "-", file], { PATH: process.env.PATH }, signal);
  const lines = stdout.toString("utf8").split("\n");
  const at = lines.findIndex((l) => l.startsWith("COPY "));
  if (at < 0) return { columns: [], rows: [] };
  const columns = /\((.*)\) FROM stdin;$/.exec(lines[at]!)?.[1]?.split(", ").map((c) => c.replace(/^"|"$/g, "")) ?? [];
  const rows: string[][] = [];
  for (let i = at + 1; i < lines.length && lines[i] !== "\\."; i++) rows.push(lines[i]!.split("\t"));
  return { columns, rows };
}

/** What a restore must know before replacing anything: the dump's migrations and the key check it was made under. */
export async function inspect(file: string, signal?: AbortSignal): Promise<{ migrations: string[]; keyCheck: string | null }> {
  const m = await tableRows(file, "_prisma_migrations", signal);
  const name = m.columns.indexOf("migration_name");
  const finished = m.columns.indexOf("finished_at");
  const migrations = m.rows.filter((r) => r[finished] !== "\\N").map((r) => r[name]!).sort();
  const s = await tableRows(file, "InstanceSettings", signal);
  const kc = s.rows[0]?.[s.columns.indexOf("keyCheck")];
  return { migrations, keyCheck: kc && kc !== "\\N" ? kc : null };
}

/** The migrations this code knows, oldest first. */
export const codeMigrations = (): string[] =>
  readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

/**
 * Replaces the whole schema with the dump, in one transaction: dropping the old schema and loading the dump either
 * both happen or neither does, so a failed restore leaves the database as it was. COMMIT is sent only after pg_restore
 * has exited cleanly; a dump that breaks off halfway kills psql instead, and the server rolls the transaction back.
 */
export function restore(databaseUrl: string, file: string): Promise<void> {
  const env = pgEnv(databaseUrl);
  return new Promise((resolve, reject) => {
    const psql = spawn("psql", ["--no-psqlrc", "--quiet", "--set", "ON_ERROR_STOP=1", "--file", "-"], { env, stdio: ["pipe", "ignore", "pipe"] });
    const reader = spawn("pg_restore", ["--no-owner", "--no-privileges", "--file", "-", file], { env: { PATH: process.env.PATH }, stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    const collect = (d: Buffer) => (err = (err + d.toString()).slice(-4000));
    psql.stderr.on("data", collect);
    reader.stderr.on("data", collect);
    let pending = 2;
    let failed: Error | null = null;
    const fail = (e: Error) => {
      failed ??= e;
      for (const p of [psql, reader]) if (p.exitCode === null) p.kill();
    };
    const closed = () => {
      if (--pending === 0) (failed ? reject(failed) : resolve());
    };
    for (const p of [psql, reader]) p.on("error", (e: NodeJS.ErrnoException) => fail(new Error(e.code === "ENOENT" ? "psql and pg_restore must be installed on the server" : e.message)));
    reader.on("close", (code) => {
      if (code === 0 && !failed) psql.stdin.end("COMMIT;\n");
      else fail(new Error(`pg_restore failed: ${lastLine(err) || `exit ${code}`}`));
      closed();
    });
    psql.on("close", (code) => {
      // psql stopping early (a failed statement) must not leave pg_restore blocked on a full pipe
      if (code !== 0) fail(new Error(`psql failed: ${lastLine(err) || `exit ${code}`}`));
      closed();
    });
    // psql stopping early closes its input; the exit code reports it, not the broken pipe.
    psql.stdin.on("error", () => undefined);
    psql.stdin.write("SET client_min_messages = warning;\nBEGIN;\nDROP SCHEMA public CASCADE;\nCREATE SCHEMA public;\n");
    reader.stdout.pipe(psql.stdin, { end: false });
  });
}

/** Brings a restored database up to this code's schema, like the container does at start. */
export async function migrateDeploy(databaseUrl: string): Promise<void> {
  const cli = require.resolve("prisma/build/index.js", { paths: [API_ROOT] });
  await run(process.execPath, [cli, "migrate", "deploy", "--schema", join(API_ROOT, "prisma", "schema.prisma")], { ...process.env, DATABASE_URL: databaseUrl });
}
