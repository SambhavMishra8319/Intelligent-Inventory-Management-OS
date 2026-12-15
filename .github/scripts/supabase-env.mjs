// CI only: reads the URL and keys of the Supabase stack that `supabase start` just created on this runner
// and hands them to later steps through $GITHUB_ENV. The keys are masked in the log first and never printed.
// Refuses anything that is not a local stack on this machine, so CI can never reach a hosted project.
import { execSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const out = process.env.GITHUB_ENV;
if (!out) throw new Error("GITHUB_ENV is not set: this script is for GitHub Actions");

const raw = execSync("npx supabase status -o json", { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
const st = JSON.parse(raw.slice(raw.indexOf("{")));
const pick = (...names) => {
  for (const n of names) if (st[n]) return st[n];
  throw new Error(`supabase status has no ${names.join(" or ")}; it has: ${Object.keys(st).join(", ")}`);
};

const url = pick("API_URL");
const host = new URL(url).hostname;
if (host !== "127.0.0.1" && host !== "localhost") throw new Error(`refusing: ${host} is not a local Supabase stack`);

const publishable = pick("PUBLISHABLE_KEY", "ANON_KEY");
const secret = pick("SECRET_KEY", "SERVICE_ROLE_KEY");
for (const v of [publishable, secret]) console.log(`::add-mask::${v}`);

appendFileSync(out, [
  `NEXT_PUBLIC_SUPABASE_URL=${url}`,
  `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=${publishable}`,
  `SUPABASE_SECRET_KEY=${secret}`,
  "",
].join("\n"));
console.log(`Local Supabase stack at ${url}; keys passed to later steps (masked).`);
