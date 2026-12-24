// CI only: photos for the restore rehearsal.  put: upload some; missing: they are gone; same: they are back, byte for byte.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";

const [mode, list] = process.argv.slice(2);
const url = process.env.BACKUP_API_URL;
if (!["127.0.0.1", "localhost"].includes(new URL(url).hostname)) throw new Error("refusing: not a local Supabase stack");
const bucket = createClient(url, process.env.BACKUP_SECRET_KEY, { auth: { persistSession: false } }).storage.from("product-images");
const hash = (b) => createHash("sha256").update(b).digest("hex");

if (mode === "put") {
  const photos = [];
  for (const [ext, type] of [["png", "image/png"], ["jpg", "image/jpeg"], ["webp", "image/webp"]]) {
    const name = `${randomUUID()}/${randomUUID()}/${randomUUID()}.${ext}`, bytes = randomBytes(200_000);
    const { error } = await bucket.upload(name, bytes, { contentType: type });
    if (error) throw error;
    photos.push({ name, type, sha256: hash(bytes) });
  }
  writeFileSync(list, JSON.stringify(photos));
} else {
  for (const p of JSON.parse(readFileSync(list, "utf8"))) {
    const { data, error } = await bucket.download(p.name);
    if (mode === "missing") { if (!error) throw new Error("a photo survived the rebuild: the rehearsal would prove nothing"); continue; }
    if (error) throw error;
    if (hash(Buffer.from(await data.arrayBuffer())) !== p.sha256 || data.type !== p.type) throw new Error(`photo differs: ${p.name}`);
  }
}
console.log(`Photos: ${mode} ok`);
