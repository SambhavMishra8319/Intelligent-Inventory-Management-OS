// CI only: after the restore rehearsal, a restored Owner can sign in with the old password, sees the shop, and can
// start the new epoch that makes devices send their work again.
import { createClient } from "@supabase/supabase-js";

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
if (!["127.0.0.1", "localhost"].includes(new URL(url).hostname)) throw new Error("refusing: not a local Supabase stack");
const options = { auth: { persistSession: false, autoRefreshToken: false } };
const admin = createClient(url, process.env["SUPABASE_SECRET_KEY"], options);

const { data, error } = await admin.auth.admin.listUsers({ perPage: 1000 });
if (error) throw error;
const owners = data.users.filter((u) => /-owner-.*@test\.local$/.test(u.email ?? ""));
let checked = 0;
for (const o of owners) {
  const c = createClient(url, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, options);
  if ((await c.auth.signInWithPassword({ email: o.email, password: "Test-password-123" })).error) continue;   // some tests disable people
  const orgs = await c.from("organizations").select("id");
  if (orgs.error || orgs.data.length !== 1) continue;
  const epoch = await c.rpc("rotate_epoch", { p_org: orgs.data[0].id });
  if (epoch.error) continue;
  if (++checked === 3) break;
}
console.log(`${checked} restored Owners signed in, saw their shop and started a new epoch (${owners.length} Owners restored).`);
if (checked < 3) { console.log("::error title=Restore::Restored Owners cannot use the app"); process.exit(1); }
