import { NextResponse } from "next/server";

export function bearer(req: Request): string | null {
  const h = req.headers.get("authorization") ?? "";
  return h.startsWith("Bearer ") ? h.slice(7) : null;
}
export const fail = (status: number, message: string) => NextResponse.json({ error: message }, { status });
/** Only same-origin browser calls (defence in depth against cross-site requests). */
export function sameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  return !origin || origin === new URL(req.url).origin;
}
