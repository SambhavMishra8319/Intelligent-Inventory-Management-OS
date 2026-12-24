import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decrypt, differences, encrypt, expired, listPhotos, pack, readPhoto, readTables, restoreSql, run, unpack, writePhoto, type Backup } from "../../scripts/backup";

const PASS = "correct horse battery";
const dump = (users: string[], orgs = ["o1\tShop"]) => ["SET session_replication_role = replica;", "",
  'COPY "auth"."users" ("id", "email") FROM stdin;', ...users, "\\.", "",
  'COPY "public"."organizations" ("id", "name") FROM stdin;', ...orgs, "\\.", "", "RESET ALL;", ""].join("\n");
const backup = (sql: string): Backup => ({ manifest: { createdAt: "2026-12-24T00:00:00.000Z", migrations: ["20261213000001"], tables: readTables(sql) }, sql });

describe("backup file", () => {
  it("round-trips, and hides the contents", () => {
    const b = backup(dump(["u1\tदुकान@test.local"]));
    const file = pack(b, PASS);
    expect(file.includes("organizations")).toBe(false);
    expect(unpack(file, PASS)).toEqual(b);
  });
  it("refuses a wrong passphrase, a changed byte, a cut file and other files", () => {
    const file = encrypt(Buffer.from("data"), PASS);
    expect(() => decrypt(file, "wrong passphrase")).toThrow("Wrong passphrase");
    const changed = Buffer.from(file); changed[changed.length - 1] ^= 1;
    expect(() => decrypt(changed, PASS)).toThrow("damaged");
    expect(() => decrypt(file.subarray(0, file.length - 1), PASS)).toThrow("damaged");
    expect(() => decrypt(Buffer.from("hello"), PASS)).toThrow("not a Smart Shop backup");
  });
});

describe("dump contents", () => {
  it("counts rows and ignores their order", () => {
    const a = backup(dump(["u1\ta", "u2\tb"])), b = backup(dump(["u2\tb", "u1\ta"]));
    expect(a.manifest.tables["auth.users"].rows).toBe(2);
    expect(differences(a.manifest, b.manifest)).toEqual([]);
  });
  it("reports missing and changed rows", () => {
    const a = backup(dump(["u1\ta", "u2\tb"])).manifest;
    expect(differences(a, backup(dump(["u1\ta"])).manifest)).toEqual(["auth.users: 2 and 1 rows"]);
    expect(differences(a, backup(dump(["u1\ta", "u2\tX"])).manifest)).toEqual(["auth.users: same number of rows, different contents"]);
  });
  it("refuses an incomplete dump", () => {
    const sql = dump(["u1\ta"]);
    expect(() => readTables(sql.replace("RESET ALL;", ""))).toThrow("incomplete");
    expect(() => readTables("SET session_replication_role = replica;\nRESET ALL;\n")).toThrow("no public.organizations");
  });
  it("restore checks the target first and clears only the shop's own tables", () => {
    const sql = restoreSql(backup(dump(["u1\ta"])));
    expect(sql.indexOf("already has shops or users")).toBeLessThan(sql.indexOf("truncate"));
    expect(sql).toContain('truncate "public"."organizations";');
  });
});

describe("Supabase's own tables", () => {
  const vectors = (rows: string) => dump(["u1\ta"]).replace("RESET ALL;", 'COPY "storage"."buckets_vectors" ("id") FROM stdin;\n' + rows + "\\.\n\nRESET ALL;");
  it("skips empty ones on restore, keeps those with data and the shop's empty tables", () => {
    expect(restoreSql(backup(vectors("")))).not.toContain("buckets_vectors");
    expect(restoreSql(backup(vectors("v1\n")))).toContain('COPY "storage"."buckets_vectors" ("id") FROM stdin;\nv1\n');
    expect(restoreSql(backup(dump(["u1\ta"], [])))).toContain('COPY "public"."organizations"');
    expect(restoreSql(backup(vectors("")))).toContain('COPY "auth"."users" ("id", "email") FROM stdin;\nu1\ta\n');
  });
});

describe("photos", () => {
  const objects = (rows: string) => dump(["u1\ta"]).replace("RESET ALL;", 'COPY "storage"."objects" ("id", "bucket_id", "name", "metadata") FROM stdin;\n' + rows + "\\.\n\nRESET ALL;");
  const photo = { bucket: "product-images", name: "org/product/1.png" };
  it("are listed from the backup's own database rows", () => {
    expect(listPhotos(objects(""))).toEqual([]);
    expect(listPhotos(objects('o1\tproduct-images\torg/product/1.png\t{"size": 3}\no2\tproduct-images\ta/b/2.jpg\t\\N\n')))
      .toEqual([photo, { bucket: "product-images", name: "a/b/2.jpg" }]);
    expect(() => listPhotos(dump(["u1\ta"]))).toThrow("no list of uploaded files");
  });
  it("round-trip exactly, and a missing or damaged one is reported", () => {
    const folder = mkdtempSync(path.join(tmpdir(), "backup-test-"));
    try {
      expect(() => readPhoto(folder, photo, PASS)).toThrow("missing");
      const bytes = Buffer.from([0, 10, 13, 255, 10, 0]);
      writePhoto(folder, photo, "image/png", bytes, PASS);
      expect(readPhoto(folder, photo, PASS)).toEqual({ type: "image/png", bytes });
      const [name] = readdirSync(path.join(folder, "photos")), file = path.join(folder, "photos", name);
      expect(name).not.toContain("product");
      const damaged = readFileSync(file); damaged[damaged.length - 1] ^= 1;
      writeFileSync(file, damaged);
      expect(() => readPhoto(folder, photo, PASS)).toThrow("damaged");
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });
});

describe("commands", () => {
  it("shows the command's own message when it stops before reading its input", () => {
    expect(() => run(process.execPath, ["-e", "process.stderr.write('refused by the database');process.exit(3)"], "x".repeat(2e7)))
      .toThrow("refused by the database");
  });
  it("says when a command does not exist", () => {
    expect(() => run("no-such-command-here", [])).toThrow("could not run");
  });
});

describe("old backups", () => {
  const name = (d: string, t = "020000") => `smart-shop-${d}T${t}Z.backup`;
  it("keeps 30 days and 12 months, and never lists other files", () => {
    const files = Array.from({ length: 500 }, (_, i) => name(new Date(Date.UTC(2026, 11, 24) - i * 86400000).toISOString().slice(0, 10)));
    const gone = expired([...files, "photo.jpg", "smart-shop-notes.txt"]);
    const kept = files.filter((f) => !gone.includes(f));
    expect(gone.every((f) => files.includes(f))).toBe(true);
    expect(kept.slice(0, 30)).toEqual(files.slice(0, 30));
    expect(new Set(kept.map((f) => f.slice(11, 18))).size).toBe(12);
    expect(kept).toHaveLength(40);   // 30 days cover December and November; 10 more months
  });
  it("keeps the newest of several on one day", () => {
    expect(expired([name("2026-12-24", "010000"), name("2026-12-24", "090000")])).toEqual([name("2026-12-24", "010000")]);
  });
});
