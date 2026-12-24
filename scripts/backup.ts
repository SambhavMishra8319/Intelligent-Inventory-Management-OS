/**
 * Encrypted off-site backup and restore of the shop's server database. Run with Node 24; needs Docker running.
 * Usage and the full restore procedure: DEV_SETUP.md section 6.
 *
 *   node scripts/backup.ts create  <folder> [--local] [--no-photos]   back up, check the file, then remove old backups
 *   node scripts/backup.ts verify  <file> [--no-photos]   decrypt and check a backup and its photos; changes nothing
 *   node scripts/backup.ts compare <file> <file>          do two backups hold the same data?
 *   node scripts/backup.ts restore <file> [--local]       load into an EMPTY database built from the same migrations
 *   node scripts/backup.ts restore-photos <file>          then upload the backup's photos; safe to repeat
 *
 * BACKUP_PASSPHRASE  required; without it a backup cannot be opened by anyone
 * BACKUP_DB_URL      the hosted database (create, restore); use --local for the local Supabase stack instead
 *
 * BACKUP_API_URL, BACKUP_SECRET_KEY   the project's API address and secret key, for the photos (create, restore-photos)
 *
 * Contains the data of the public, app, auth and storage schemas. Photos are kept beside the backups in "photos": each
 * is saved once (the app never changes an uploaded photo) and shared by all backups in the folder, so copy the whole
 * folder. Does NOT contain Supabase project settings or the notification schedule.
 */
import { spawnSync } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { createClient } from "@supabase/supabase-js";

const MAGIC = Buffer.from("SSOSBK1\n");
const SALT = 16, IV = 12, TAG = 16;
const SCRYPT = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
const SCHEMAS = "public,app,auth,storage";
const MAX_OUTPUT = 1024 * 1024 * 1024;
const FILE_NAME = /^smart-shop-(\d{4}-\d{2}-\d{2})T\d{6}Z\.backup$/;

export interface Manifest { createdAt: string; migrations: string[]; tables: Record<string, { rows: number; sha256: string }> }
export interface Backup { manifest: Manifest; sql: string }

// ---------------------------------------------------------------- file format
const keys = new Map<string, Buffer>();                       // deriving a key is slow on purpose: once per salt
function keyFor(passphrase: string, salt: Buffer): Buffer {
  const id = salt.toString("hex") + passphrase;
  if (!keys.has(id)) keys.set(id, scryptSync(passphrase, salt, 32, SCRYPT));
  return keys.get(id)!;
}

export function encrypt(plain: Buffer, passphrase: string, salt: Buffer = randomBytes(SALT)): Buffer {
  const iv = randomBytes(IV);
  const c = createCipheriv("aes-256-gcm", keyFor(passphrase, salt), iv);
  c.setAAD(MAGIC);
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([MAGIC, salt, iv, c.getAuthTag(), body]);
}

export function decrypt(file: Buffer, passphrase: string): Buffer {
  const head = MAGIC.length + SALT + IV + TAG;
  if (file.length < head || !file.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("This is not a Smart Shop backup file.");
  let at = MAGIC.length;
  const take = (n: number) => file.subarray(at, (at += n));
  const salt = take(SALT), iv = take(IV), tag = take(TAG);
  const d = createDecipheriv("aes-256-gcm", keyFor(passphrase, salt), iv, { authTagLength: TAG });
  d.setAAD(MAGIC);
  d.setAuthTag(tag);
  try {
    return Buffer.concat([d.update(file.subarray(head)), d.final()]);
  } catch {
    throw new Error("Wrong passphrase, or the backup file is damaged.");
  }
}

export function pack(b: Backup, passphrase: string): Buffer {
  return encrypt(gzipSync(Buffer.from(JSON.stringify(b.manifest) + "\n" + b.sql)), passphrase);
}

export function unpack(file: Buffer, passphrase: string): Backup {
  const text = gunzipSync(decrypt(file, passphrase)).toString("utf8");
  const nl = text.indexOf("\n");
  const b = { manifest: JSON.parse(text.slice(0, nl)) as Manifest, sql: text.slice(nl + 1) };
  if (JSON.stringify(readTables(b.sql)) !== JSON.stringify(b.manifest.tables)) throw new Error("The backup's contents do not match its list of tables.");
  return b;
}

// ---------------------------------------------------------------- dump contents
/** Rows and a content hash per table (row order ignored). Throws when the dump is cut short. */
export function readTables(sql: string): Manifest["tables"] {
  if (!/^SET session_replication_role = replica;/m.test(sql) || !sql.trimEnd().endsWith("RESET ALL;")) throw new Error("The database dump is incomplete.");
  const tables: Manifest["tables"] = {};
  let name: string | null = null, rows: string[] = [];
  for (const raw of sql.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (name === null) {
      const m = /^COPY "([^"]+)"\."([^"]+)" \(.*\) FROM stdin;$/.exec(line);
      if (m) { name = `${m[1]}.${m[2]}`; rows = []; }
      else if (/^INSERT INTO /.test(line)) throw new Error("Unexpected dump format (INSERT instead of COPY).");
    } else if (line === "\\.") {
      tables[name] = { rows: rows.length, sha256: createHash("sha256").update(rows.sort().join("\n")).digest("hex") };
      name = null;
    } else rows.push(line);
  }
  if (name !== null) throw new Error(`The database dump is incomplete (inside ${name}).`);
  for (const t of ["public.organizations", "auth.users"]) if (!tables[t]) throw new Error(`The database dump has no ${t} table.`);
  return tables;
}

export function differences(a: Manifest, b: Manifest): string[] {
  const out: string[] = [];
  if (a.migrations.join() !== b.migrations.join()) out.push("migrations differ");
  for (const t of [...new Set([...Object.keys(a.tables), ...Object.keys(b.tables)])].sort()) {
    const x = a.tables[t], y = b.tables[t];
    if (!x || !y) out.push(`${t}: only in one backup`);
    else if (x.rows !== y.rows) out.push(`${t}: ${x.rows} and ${y.rows} rows`);
    else if (x.sha256 !== y.sha256) out.push(`${t}: same number of rows, different contents`);
  }
  return out;
}

/** One transaction: refuse a database in use, clear what the migrations seeded, load the data. */
export function restoreSql(b: Backup): string {
  const own = Object.keys(b.manifest.tables).filter((t) => /^(public|app)\.\w+$/.test(t)).map((t) => `"${t.replace(".", '"."')}"`);
  // Supabase lets nobody else write to some of its own tables (e.g. storage.buckets_vectors), not even zero rows.
  // Empty ones need no loading; one with data stays, so a restore that cannot load it fails instead of losing it.
  const sql = b.sql.replace(/^COPY "(?:auth|storage)"\."[^"]+" \(.*\) FROM stdin;\r?\n\\\.\r?\n/gm, "");
  return `do $guard$
declare v text[];
begin
  if exists (select 1 from public.organizations) or exists (select 1 from auth.users) then
    raise exception 'This database already has shops or users. Restore only into a new, empty database.';
  end if;
  select array_agg(version::text order by version) into v from supabase_migrations.schema_migrations;
  if v is distinct from array[${b.manifest.migrations.map((m) => `'${m.replace(/\D/g, "")}'`).join(",")}]::text[] then
    raise exception 'This database was not built from the same migrations as the backup.';
  end if;
end $guard$;
SET session_replication_role = replica;
truncate ${own.join(", ")};
delete from storage.buckets;
${sql}`;
}

// ---------------------------------------------------------------- photos
export interface Photo { bucket: string; name: string }

/** The uploaded files the backup's database knows about. */
export function listPhotos(sql: string): Photo[] {
  const m = /^COPY "storage"\."objects" \((.*)\) FROM stdin;\r?\n([\s\S]*?)^\\\.\r?$/m.exec(sql);
  if (!m) throw new Error("The backup has no list of uploaded files.");
  const columns = m[1].split(", ").map((c) => c.replaceAll('"', ""));
  const bucket = columns.indexOf("bucket_id"), name = columns.indexOf("name");
  if (bucket < 0 || name < 0) throw new Error("Unexpected list of uploaded files.");
  return m[2].split("\n").filter(Boolean).map((l) => l.split("\t")).map((r) => ({ bucket: r[bucket], name: r[name] }));
}

const photoFile = (folder: string, p: Photo) =>
  path.join(folder, "photos", createHash("sha256").update(`${p.bucket}/${p.name}`).digest("hex") + ".photo");

export function writePhoto(folder: string, p: Photo, type: string, bytes: Buffer, passphrase: string, salt?: Buffer) {
  mkdirSync(path.join(folder, "photos"), { recursive: true });
  const file = photoFile(folder, p);
  writeFileSync(file + ".part", encrypt(Buffer.concat([Buffer.from(JSON.stringify({ ...p, type }) + "\n"), bytes]), passphrase, salt), { mode: 0o600 });
  renameSync(file + ".part", file);
}

export function readPhoto(folder: string, p: Photo, passphrase: string): { type: string; bytes: Buffer } {
  const file = photoFile(folder, p);
  if (!existsSync(file)) throw new Error(`Photo missing from the backup: ${p.name}`);
  const plain = decrypt(readFileSync(file), passphrase);
  const nl = plain.indexOf("\n");
  const head = JSON.parse(plain.subarray(0, nl).toString("utf8")) as Photo & { type: string };
  if (head.bucket !== p.bucket || head.name !== p.name) throw new Error(`Photo file mixed up: ${p.name}`);
  return { type: head.type, bytes: plain.subarray(nl + 1) };
}

function storage() {
  const url = process.env.BACKUP_API_URL, key = process.env.BACKUP_SECRET_KEY;
  if (!url || !key) throw new Error("Set BACKUP_API_URL and BACKUP_SECRET_KEY for the photos (create also accepts --no-photos).");
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } }).storage;
}

/** Runs the work for every photo; one failure does not stop the others, but the command still fails at the end. */
async function eachPhoto(photos: Photo[], work: (p: Photo) => Promise<void> | void) {
  const failed: string[] = [];
  for (const p of photos) try { await work(p); } catch (e) { failed.push(`${p.name}: ${(e as Error).message}`); }
  if (failed.length) throw new Error(`${failed.length} of ${photos.length} photos FAILED:\n  ${failed.slice(0, 20).join("\n  ")}`);
}

async function savePhotos(folder: string, photos: Photo[], passphrase: string, from: ReturnType<typeof storage>) {
  const salt = randomBytes(SALT);
  let added = 0;
  await eachPhoto(photos, async (p) => {
    try { readPhoto(folder, p, passphrase); return; } catch { /* not saved yet, or damaged on the drive: fetch it */ }
    const { data, error } = await from.from(p.bucket).download(p.name);
    if (error) throw error;
    writePhoto(folder, p, data.type, Buffer.from(await data.arrayBuffer()), passphrase, salt);
    readPhoto(folder, p, passphrase);
    added++;
  });
  console.log(`Photos: ${photos.length} in this backup, ${added} newly saved.`);
}

// ---------------------------------------------------------------- retention
/** Old backups to remove: keeps the newest file of each of the latest 30 days and 12 months; ignores other files. */
export function expired(files: string[], days = 30, months = 12): string[] {
  const ours = files.filter((f) => FILE_NAME.test(f)).sort().reverse();
  const keep = new Set<string>();
  const newestPer = (len: number, count: number) => {
    const seen = new Set<string>();
    for (const f of ours) {
      const period = FILE_NAME.exec(f)![1].slice(0, len);
      if (!seen.has(period) && seen.size < count) { seen.add(period); keep.add(f); }
    }
  };
  newestPer(10, days);
  newestPer(7, months);
  return ours.filter((f) => !keep.has(f));
}

// ---------------------------------------------------------------- commands
export function run(cmd: string, args: string[], input?: string, env?: Record<string, string>): string {
  const r = spawnSync(cmd, args, { input, encoding: "utf8", maxBuffer: MAX_OUTPUT, env: { ...process.env, ...env } });
  // A command that stops early (a refused restore) also breaks the input pipe: its own message matters more than that.
  if (r.error && !r.status) throw new Error(`${cmd} could not run: ${r.error.message}`);
  if (r.status !== 0) {
    const url = process.env.BACKUP_DB_URL;
    const message = url ? r.stderr.replaceAll(url, "<database>") : r.stderr;
    throw new Error(`${cmd} failed: ${message.trim().slice(-2000)}`);
  }
  return r.stdout;
}

function databaseUrl(): string {
  const url = process.env.BACKUP_DB_URL;
  if (!url) throw new Error("Set BACKUP_DB_URL to the database's address, or add --local.");
  return url;
}

function psql(local: boolean, sql: string): string {
  const flags = ["-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "--single-transaction"];
  if (local) {
    const id = /"project_id"\s*:\s*"([^"]+)"/.exec(readFileSync("supabase/config.jsonc", "utf8"))![1];
    return run("docker", ["exec", "-i", `supabase_db_${id}`, "psql", "-U", "postgres", ...flags], sql);
  }
  return run("docker", ["run", "--rm", "-i", "-e", "BACKUP_DB_URL", "postgres:17-alpine", "sh", "-c", `exec psql "$BACKUP_DB_URL" ${flags.join(" ")}`], sql, { BACKUP_DB_URL: databaseUrl() });
}

async function create(folder: string, local: boolean, photos: boolean, passphrase: string) {
  const from = photos ? storage() : null;
  const last = existsSync(folder) ? readdirSync(folder).filter((f) => FILE_NAME.test(f)).sort().pop() : undefined;
  if (last) try { decrypt(readFileSync(path.join(folder, last)), passphrase); } catch {
    throw new Error(`The passphrase does not open the last backup here (${last}), or that file is damaged. Use the same passphrase, or a new folder.`);
  }
  const migrations = psql(local, "select version from supabase_migrations.schema_migrations order by version;").trim().split(/\s+/);
  const sql = run(process.execPath, ["node_modules/supabase/dist/supabase.js", "db", "dump", ...(local ? ["--local"] : ["--db-url", databaseUrl()]),
    "--data-only", "--use-copy", "--schema", SCHEMAS]);
  const now = new Date().toISOString();
  const backup: Backup = { manifest: { createdAt: now, migrations, tables: readTables(sql) }, sql };
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `smart-shop-${now.slice(0, 19).replaceAll(":", "")}Z.backup`);
  writeFileSync(file + ".part", pack(backup, passphrase), { flag: "wx", mode: 0o600 });
  unpack(readFileSync(file + ".part"), passphrase);           // read back before it counts as a backup
  renameSync(file + ".part", file);
  describe(file, backup.manifest);
  if (from) await savePhotos(folder, listPhotos(sql), passphrase, from);
  else console.log("Photos were NOT backed up (--no-photos).");
  for (const old of expired(readdirSync(folder))) { unlinkSync(path.join(folder, old)); console.log(`Removed old backup ${old}`); }
}

function describe(file: string, m: Manifest) {
  const rows = Object.values(m.tables).reduce((n, t) => n + t.rows, 0);
  console.log(`${file}: good. Made ${m.createdAt}; ${Object.keys(m.tables).length} tables, ${rows} rows, ${m.migrations.length} migrations.`);
}

async function main(argv: string[]) {
  const local = argv.includes("--local");
  const photos = !argv.includes("--no-photos");
  const [command, first, second] = argv.filter((a) => a !== "--local" && a !== "--no-photos");
  const passphrase = process.env.BACKUP_PASSPHRASE ?? "";
  if (!first || !["create", "verify", "compare", "restore", "restore-photos"].includes(command) || (command === "compare" && !second)) {
    throw new Error("Usage: node scripts/backup.ts create <folder> | verify <file> | compare <file> <file> | restore <file> | restore-photos <file>   [--local] [--no-photos]");
  }
  if (passphrase.length < 12) throw new Error("Set BACKUP_PASSPHRASE (at least 12 characters). Keep a copy somewhere safe: a backup cannot be opened without it.");
  if (command === "create") return create(first, local, photos, passphrase);
  const backup = unpack(readFileSync(first), passphrase);
  const folder = path.dirname(first);
  if (command === "verify") {
    describe(first, backup.manifest);
    if (!photos) return console.log("Photos were not checked (--no-photos).");
    const list = listPhotos(backup.sql);
    await eachPhoto(list, (p) => void readPhoto(folder, p, passphrase));
    return console.log(`Photos: all ${list.length} are there and readable.`);
  }
  if (command === "restore-photos") {
    const to = storage(), list = listPhotos(backup.sql);
    await eachPhoto(list, async (p) => {
      const { type, bytes } = readPhoto(folder, p, passphrase);
      const { error } = await to.from(p.bucket).upload(p.name, bytes, { contentType: type, upsert: true });
      if (error) throw error;
    });
    return console.log(`Photos: ${list.length} restored.`);
  }
  if (command === "compare") {
    const diff = differences(backup.manifest, unpack(readFileSync(second), passphrase).manifest);
    if (diff.length) throw new Error(`The backups differ:\n  ${diff.join("\n  ")}`);
    return console.log(`Same data in all ${Object.keys(backup.manifest.tables).length} tables.`);
  }
  psql(local, restoreSql(backup));
  console.log("Database restored. Next: restore-photos, then follow the steps after a restore in DEV_SETUP.md section 6 before devices connect.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => { console.error((e as Error).message); process.exitCode = 1; });
}
