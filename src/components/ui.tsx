"use client";
import { Children, forwardRef, useCallback, useEffect, useId, useRef, useState, type ReactNode, type ButtonHTMLAttributes, type InputHTMLAttributes,
  type SelectHTMLAttributes, type TextareaHTMLAttributes } from "react";
import Link from "next/link";
import { AlertTriangle, CheckCircle2, Info, Loader2, X } from "lucide-react";
import { LEAVING } from "./navigate";

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

type Variant = "primary" | "secondary" | "ghost" | "danger";
/**
 * Runs one save at a time. A second click while the first save is still running is ignored — the ref catches it even
 * before React has re-rendered the button as disabled — so a double-click never records a payment or expense twice.
 */
export function useSubmitOnce() {
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const run = useCallback(async (fn: () => Promise<void>) => {
    if (running.current) return;
    running.current = true; setBusy(true);
    try { await fn(); } finally { running.current = false; setBusy(false); }
  }, []);
  return { busy, run };
}

export const Button = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; busy?: boolean; size?: "sm" | "md" }>(
  function Button({ variant = "secondary", busy, size = "md", className, children, disabled, ...p }, ref) {
    return (
      <button ref={ref} {...p} disabled={disabled || busy}
        className={cx("inline-flex items-center justify-center gap-1.5 rounded-md font-medium whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed",
          size === "sm" ? "h-8 px-2.5 text-[13px]" : "h-9 px-3.5",
          variant === "primary" && "bg-primary text-primary-ink hover:brightness-110",
          variant === "secondary" && "border border-line bg-panel hover:bg-hover",
          variant === "ghost" && "hover:bg-hover",
          variant === "danger" && "bg-critical text-white hover:brightness-110", className)}>
        {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}{children}
      </button>
    );
  });

export function LinkButton({ href, children, variant = "secondary", className }: { href: string; children: ReactNode; variant?: Variant; className?: string }) {
  return (
    <Link href={href} className={cx("inline-flex h-9 items-center gap-1.5 rounded-md px-3.5 font-medium whitespace-nowrap",
      variant === "primary" ? "bg-primary text-primary-ink hover:brightness-110" : "border border-line bg-panel hover:bg-hover", className)}>
      {children}
    </Link>
  );
}

const inputCls = "h-9 w-full rounded-md border border-line bg-panel px-2.5 text-ink placeholder:text-muted/70 focus:border-primary focus:outline-none aria-[invalid=true]:border-critical";

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input({ className, ...p }, ref) {
  return <input ref={ref} {...p} className={cx(inputCls, className)} />;
});
export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(function Select({ className, ...p }, ref) {
  return <select ref={ref} {...p} className={cx(inputCls, "pr-7", className)} />;
});
export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function Textarea({ className, ...p }, ref) {
  return <textarea ref={ref} {...p} className={cx(inputCls, "h-auto min-h-20 py-2", className)} />;
});

export function Field({ label, error, hint, children, className }: { label: string; error?: string | null; hint?: string; children: (id: string) => ReactNode; className?: string }) {
  const id = useId();
  return (
    <div className={cx("flex flex-col gap-1", className)}>
      <label htmlFor={id} className="text-[13px] font-medium text-ink">{label}</label>
      {children(id)}
      {error ? <p role="alert" className="text-[13px] text-critical">{error}</p> : hint ? <p className="text-[12px] text-muted">{hint}</p> : null}
    </div>
  );
}

export function Card({ title, actions, children, className, pad = true }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string; pad?: boolean }) {
  return (
    <section className={cx("rounded-lg border border-line bg-panel", className)}>
      {(title || actions) && (
        <header className="flex items-center justify-between gap-2 border-b border-line px-4 py-2.5">
          <h2 className="text-[15px] font-semibold">{title}</h2>
          <div className="flex items-center gap-2">{actions}</div>
        </header>
      )}
      <div className={pad ? "p-4" : ""}>{children}</div>
    </section>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-[22px] font-semibold leading-tight">{title}</h1>
        {subtitle && <p className="mt-0.5 text-muted">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

type Tone = "neutral" | "ok" | "low" | "critical" | "info";
export function Badge({ tone = "neutral", children, className }: { tone?: Tone; children: ReactNode; className?: string }) {
  return (
    <span className={cx("inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[12px] font-medium whitespace-nowrap",
      tone === "neutral" && "bg-hover text-muted", tone === "ok" && "bg-ok-soft text-ok", tone === "low" && "bg-low-soft text-low",
      tone === "critical" && "bg-critical-soft text-critical", tone === "info" && "bg-primary-soft text-primary", className)}>
      {children}
    </span>
  );
}

export function Notice({ tone = "info", title, children, action }: { tone?: "info" | "low" | "critical" | "ok"; title?: string; children?: ReactNode; action?: ReactNode }) {
  const Icon = tone === "ok" ? CheckCircle2 : tone === "info" ? Info : AlertTriangle;
  return (
    <div role={tone === "critical" ? "alert" : "status"} className={cx("flex items-start gap-2.5 rounded-md border px-3 py-2.5",
      tone === "info" && "border-primary/30 bg-primary-soft", tone === "low" && "border-low/30 bg-low-soft",
      tone === "critical" && "border-critical/30 bg-critical-soft", tone === "ok" && "border-ok/30 bg-ok-soft")}>
      <Icon className={cx("mt-0.5 size-4 shrink-0", tone === "info" && "text-primary", tone === "low" && "text-low",
        tone === "critical" && "text-critical", tone === "ok" && "text-ok")} aria-hidden />
      <div className="min-w-0 flex-1">
        {title && <p className="font-medium">{title}</p>}
        {children && <div className="text-[13px] text-ink/90">{children}</div>}
      </div>
      {action}
    </div>
  );
}

export function Empty({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
      <p className="font-medium">{title}</p>
      {children && <p className="max-w-md text-muted">{children}</p>}
      {action}
    </div>
  );
}

export function Loading({ label = "Loading" }: { label?: string }) {
  return <div className="flex items-center gap-2 p-6 text-muted" role="status"><Loader2 className="size-4 animate-spin" aria-hidden />{label}…</div>;
}

/** Rows drawn at first and added by "Show more": thousands of rows at once make a page slow to open (PRD section 8). */
const TABLE_ROWS = 100;

/** `all`: draw every row. Needed where rows are filled in or approved, so nothing is submitted without being seen. */
export function Table({ head, children, empty, all }: { head: ReactNode[]; children: ReactNode; empty?: ReactNode; all?: boolean }) {
  const [limit, setLimit] = useState(TABLE_ROWS);
  const rows = Children.toArray(children);
  const more = all ? 0 : rows.length - limit;
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-left">
        <thead><tr className="border-b border-line text-[12px] uppercase tracking-wide text-muted">
          {head.map((h, i) => <th key={i} scope="col" className="px-3 py-2 font-medium">{h}</th>)}
        </tr></thead>
        <tbody className="[&>tr]:border-b [&>tr]:border-line [&>tr:last-child]:border-0 [&_td]:px-3 [&_td]:py-2">{more > 0 ? rows.slice(0, limit) : rows}</tbody>
      </table>
      {more > 0 && <div className="flex items-center justify-center gap-3 border-t border-line p-2 text-[13px] text-muted" data-testid="more-rows">
        Showing {limit} of {rows.length}. <button type="button" className="text-primary hover:underline" onClick={() => setLimit(limit + 2 * TABLE_ROWS)}>Show more</button></div>}
      {empty}
    </div>
  );
}

export function Modal({ open, onClose, title, children, footer, wide }: { open: boolean; onClose: () => void; title: string; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog ref={ref} onClose={onClose} onCancel={(e) => { e.preventDefault(); onClose(); }}
      className={cx("m-auto w-[calc(100%-2rem)] rounded-lg border border-line bg-panel p-0 text-ink backdrop:bg-black/40", wide ? "max-w-3xl" : "max-w-lg")}>
      {open && <>
        <header className="flex items-center justify-between border-b border-line px-4 py-3">
          <h2 className="text-[16px] font-semibold">{title}</h2>
          <button onClick={onClose} className="rounded p-1 hover:bg-hover" aria-label="Close"><X className="size-4" /></button>
        </header>
        <div className="max-h-[70vh] overflow-y-auto p-4">{children}</div>
        {footer && <footer className="flex justify-end gap-2 border-t border-line px-4 py-3">{footer}</footer>}
      </>}
    </dialog>
  );
}

export function Tabs<T extends string>({ value, onChange, items }: { value: T; onChange: (v: T) => void; items: { value: T; label: ReactNode }[] }) {
  return (
    <div role="tablist" className="mb-3 flex gap-1 overflow-x-auto border-b border-line">
      {items.map((it) => (
        <button key={it.value} role="tab" aria-selected={value === it.value} onClick={() => onChange(it.value)}
          className={cx("-mb-px border-b-2 px-3 py-2 font-medium whitespace-nowrap", value === it.value ? "border-primary text-primary" : "border-transparent text-muted hover:text-ink")}>
          {it.label}
        </button>
      ))}
    </div>
  );
}

export function Stat({ label, value, tone, hint, href }: { label: string; value: ReactNode; tone?: Tone; hint?: ReactNode; href?: string }) {
  const body = (
    <div className={cx("rounded-lg border border-line bg-panel px-4 py-3", href && "hover:border-primary/50")}>
      <p className="text-[12px] font-medium uppercase tracking-wide text-muted">{label}</p>
      <p className={cx("num mt-1 text-[24px] font-semibold", tone === "critical" && "text-critical", tone === "low" && "text-low", tone === "ok" && "text-ok")}>{value}</p>
      {hint && <p className="mt-0.5 text-[12px] text-muted">{hint}</p>}
    </div>
  );
  return href ? <Link href={href}>{body}</Link> : body;
}

/** Toasts: "Saved on this device" vs "Synced" wording is decided by callers. */
type ToastItem = { id: number; tone: "ok" | "critical" | "info"; text: string };
let pushToast: ((t: Omit<ToastItem, "id">) => void) | null = null;
export const toast = {
  ok: (text: string) => pushToast?.({ tone: "ok", text }),
  error: (text: string) => pushToast?.({ tone: "critical", text }),
  info: (text: string) => pushToast?.({ tone: "info", text }),
};
const TOASTS_KEY = "smartshop-toasts";
type KeptToast = { tone: ToastItem["tone"]; text: string; until: number };
export function Toaster() {
  const [items, setItems] = useState<ToastItem[]>([]);
  useEffect(() => {
    let n = 0;
    const live = new Map<number, KeptToast>();
    const show = (t: KeptToast) => {
      const id = ++n;
      live.set(id, t);
      setItems((x) => [...x, { id, tone: t.tone, text: t.text }]);
      setTimeout(() => { live.delete(id); setItems((x) => x.filter((i) => i.id !== id)); }, t.until - Date.now());
    };
    pushToast = (t) => show({ ...t, until: Date.now() + (t.tone === "critical" ? 8000 : 3500) });
    // offline, opening another screen is a page load (D62): messages still showing are shown again on the next page.
    // Only then: after a reload or a typed address, an old "Saved" would look like it was about the new page
    const keep = () => { if (live.size) sessionStorage.setItem(TOASTS_KEY, JSON.stringify([...live.values()])); };
    window.addEventListener(LEAVING, keep);
    const kept = sessionStorage.getItem(TOASTS_KEY);
    sessionStorage.removeItem(TOASTS_KEY);
    // at least 2 s on the new page, however long it took to open; nothing that ended over a minute ago
    for (const t of kept ? (JSON.parse(kept) as KeptToast[]) : [])
      if (Date.now() - t.until < 60_000) show({ ...t, until: Math.max(t.until, Date.now() + 2000) });
    return () => { pushToast = null; window.removeEventListener(LEAVING, keep); };
  }, []);
  return (
    <div aria-live="polite" className="pointer-events-none fixed right-4 bottom-20 z-50 flex flex-col gap-2 md:bottom-4">
      {items.map((t) => (
        <div key={t.id} className={cx("pointer-events-auto max-w-sm rounded-md border px-3 py-2 shadow-sm",
          t.tone === "ok" && "border-ok/30 bg-ok-soft", t.tone === "critical" && "border-critical/30 bg-critical-soft", t.tone === "info" && "border-line bg-panel")}>
          {t.text}
        </div>
      ))}
    </div>
  );
}

export function ConfirmButton({ children, confirm, onConfirm, variant = "danger", needReason }: { children: ReactNode; confirm: string; onConfirm: (reason: string) => Promise<void> | void; variant?: Variant; needReason?: boolean }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <>
      <Button variant={variant === "danger" ? "secondary" : variant} onClick={() => setOpen(true)}>{children}</Button>
      <Modal open={open} onClose={() => setOpen(false)} title="Please confirm"
        footer={<><Button onClick={() => setOpen(false)}>Cancel</Button>
          <Button variant={variant} busy={busy} disabled={needReason && !reason.trim()} onClick={async () => {
            setBusy(true);
            try { await onConfirm(reason.trim()); setOpen(false); } finally { setBusy(false); }
          }}>Confirm</Button></>}>
        <p>{confirm}</p>
        {needReason && <Field label="Reason" className="mt-3">{(id) => <Input id={id} value={reason} onChange={(e) => setReason(e.target.value)} autoFocus />}</Field>}
      </Modal>
    </>
  );
}
