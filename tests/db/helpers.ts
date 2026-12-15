import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { makeEnvelope, type ApplyResult, type OpEnvelope } from "@/offline/envelope";
import { provisionDeviceIdentity, deviceEmail } from "@/lib/supabase/device-identity";
import { uuidv7 } from "@/lib/ids";

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const PUB = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!;
const SECRET = process.env.SUPABASE_SECRET_KEY!;

export const admin = () => createClient(URL, SECRET, { auth: { persistSession: false, autoRefreshToken: false } });
export const anon = () => createClient(URL, PUB, { auth: { persistSession: false, autoRefreshToken: false } });

const run = Math.random().toString(36).slice(2, 8);
let counter = 0;
export const PASSWORD = "Test-password-123";

export async function newUser(label: string): Promise<{ id: string; email: string; client: SupabaseClient }> {
  const email = `${label}-${run}-${++counter}@test.local`;
  const { data, error } = await admin().auth.admin.createUser({ email, password: PASSWORD, email_confirm: true });
  if (error) throw error;
  return { id: data.user!.id, email, client: await signIn(email, PASSWORD) };
}

export async function signIn(email: string, password: string): Promise<SupabaseClient> {
  const c = anon();
  const { error } = await c.auth.signInWithPassword({ email, password });
  if (error) throw error;
  return c;
}

export async function rpc<T = unknown>(c: SupabaseClient, fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await c.rpc(fn, args);
  if (error) throw new Error(`${fn}: ${error.message}`);
  return data as T;
}

export interface Device { id: string; secret: string; series: string; client: SupabaseClient; seq: number }
export interface Org {
  orgId: string; shopId: string; owner: Awaited<ReturnType<typeof newUser>>; device: Device;
  receivingId: string; roles: Record<string, string>;
}

export async function registerDevice(owner: SupabaseClient, shopId: string, name = "Laptop"): Promise<Device> {
  const r = await rpc<{ deviceId: string; secret: string; seriesCode: string }>(owner, "register_device",
    { p_shop: shopId, p_name: name });
  await provisionDeviceIdentity(admin(), r.deviceId, r.secret);
  const client = await signIn(deviceEmail(r.deviceId), r.secret);
  return { id: r.deviceId, secret: r.secret, series: r.seriesCode, client, seq: 0 };
}

export async function setupOrg(label = "org"): Promise<Org> {
  const owner = await newUser(label + "-owner");
  const { organizationId, shopId } = await rpc<{ organizationId: string; shopId: string }>(owner.client,
    "create_organization", { p_name: `${label} ${run}`, p_shop_code: "S1", p_shop_name: "Main shop" });
  const device = await registerDevice(owner.client, shopId);
  const { data: locs } = await owner.client.from("locations").select("id,kind").eq("shop_id", shopId);
  const { data: roles } = await owner.client.from("roles").select("id,code").eq("organization_id", organizationId);
  return { orgId: organizationId, shopId, owner, device, receivingId: locs!.find((l) => l.kind === "receiving")!.id,
    roles: Object.fromEntries(roles!.map((r) => [r.code, r.id])) };
}

/** Adds a member with a role and enrols them on the org's device. */
export async function addStaff(org: Org, role: string, label = role) {
  const u = await newUser(label);
  await rpc(org.owner.client, "add_member", { p_org: org.orgId, p_email: u.email, p_role_id: org.roles[role], p_shop: null });
  await rpc(u.client, "enroll_on_device", { p_device: org.device.id, p_secret: org.device.secret });
  return u;
}

export async function envelope(org: Org, type: string, payload: Record<string, unknown>,
  opts: { actor?: string; device?: Device; approver?: string; dependsOn?: string[]; supersedes?: string; opId?: string; occurredAt?: string } = {}) {
  const device = opts.device ?? org.device;
  return makeEnvelope({ type, payload, organizationId: org.orgId, shopId: org.shopId, deviceId: device.id,
    deviceSeq: ++device.seq, actorUserId: opts.actor ?? org.owner.id, approverUserId: opts.approver,
    dependsOn: opts.dependsOn, supersedes: opts.supersedes, opId: opts.opId, occurredAt: opts.occurredAt });
}

export async function send(org: Org, env: OpEnvelope, opts: { client?: SupabaseClient; device?: Device } = {}) {
  const device = opts.device ?? org.device;
  return rpc<ApplyResult>(opts.client ?? device.client, "apply_operation", { p_op: env, p_device_secret: device.secret });
}

export async function op(org: Org, type: string, payload: Record<string, unknown>,
  opts: Parameters<typeof envelope>[3] & { client?: SupabaseClient } = {}) {
  return send(org, await envelope(org, type, payload, opts), { client: opts.client, device: opts.device });
}

export const id = uuidv7;

/** Creates a simple product (default variant) and returns ids. */
export async function product(org: Org, name: string, price = "100.00", extra: Record<string, unknown> = {}) {
  const productId = id(), variantId = id();
  const r = await op(org, "product.create", { id: productId, fields: { name, ...extra },
    variants: [{ id: variantId, is_default: true, sku: "SKU-" + variantId.slice(-8), selling_price: price }] });
  if (r.status !== "applied") throw new Error("product.create " + JSON.stringify(r));
  return { productId, variantId };
}

export async function location(org: Org, code: string, parentId: string | null = null) {
  const lid = id();
  const r = await op(org, "location.upsert", { id: lid, fields: { code, name: "Shelf " + code, parent_id: parentId } });
  if (r.status !== "applied") throw new Error("location.upsert " + JSON.stringify(r));
  return lid;
}

export async function stockIn(org: Org, variantId: string, locationId: string, qty: string) {
  const r = await op(org, "stock.in", { documentId: id(), lines: [{ variantId, locationId, qty }] });
  if (r.status !== "applied") throw new Error("stock.in " + JSON.stringify(r));
  return r;
}

export async function balance(org: Org, variantId: string, locationId: string, condition = "sellable") {
  const { data } = await admin().from("inventory_balances").select("qty")
    .eq("variant_id", variantId).eq("location_id", locationId).eq("condition", condition).maybeSingle();
  return data ? Number(data.qty) : 0;
}

export async function ledgerSum(variantId: string, locationId: string, condition = "sellable") {
  const { data } = await admin().from("inventory_transactions").select("qty,from_location_id,to_location_id,from_condition,to_condition")
    .eq("variant_id", variantId);
  return (data ?? []).reduce((s, t) => s
    + (t.to_location_id === locationId && t.to_condition === condition ? Number(t.qty) : 0)
    - (t.from_location_id === locationId && t.from_condition === condition ? Number(t.qty) : 0), 0);
}
