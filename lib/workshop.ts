import "server-only";
import { db } from "./db";
import { workshopUntil as ccfWorkshopUntil } from "./ccf";

/*
 * Връзка с AI Работилница (сървърът в Render, същият, който ползва tools.podbg.com/admin.html).
 * Таблото е източникът на истината за членовете на „Творя с AI“:
 *   действащ член → активен достъп; „Прекратява се“ → достъп до края на платения период;
 *   „За премахване“ и „Напуснал“ → достъпът се спира.
 * Ученичките от менторството с действащ достъп не се спират.
 */

const BASE = () => (process.env.WORKSHOP_API_URL || "https://smart-name-tool.onrender.com").replace(/\/$/, "");
export const workshopConfigured = () => Boolean(process.env.WORKSHOP_ADMIN_KEY);
export const workshopAuto = () => workshopConfigured() && process.env.WORKSHOP_SYNC === "true";

async function call(path: string, init: RequestInit = {}, timeoutMs = 20000): Promise<any> {
  const key = process.env.WORKSHOP_ADMIN_KEY;
  if (!key) throw new Error("липсва WORKSHOP_ADMIN_KEY");
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(BASE() + path, {
      ...init, signal: ctrl.signal, cache: "no-store",
      headers: { "Content-Type": "application/json", "X-Admin-Key": key, ...(init.headers ?? {}) },
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`AI Работилница отговори ${res.status}: ${text.slice(0, 150)}`);
    try { return JSON.parse(text); } catch { return text; }
  } catch (err) {
    if ((err as Error).name === "AbortError") throw new Error("AI Работилница не отговори навреме");
    throw err;
  } finally {
    clearTimeout(t);
  }
}

export type WsMember = { email: string; name: string | null; status: string; access_until: string | null };

export async function listWorkshop(timeoutMs?: number): Promise<Map<string, WsMember>> {
  const j = await call("/members", {}, timeoutMs);
  const arr: WsMember[] = Array.isArray(j) ? j : j?.members ?? [];
  return new Map(arr.map((m) => [String(m.email).trim().toLowerCase(), m]));
}

async function setAccess(email: string, status: "active" | "inactive", until: string | null) {
  await call("/members/access", { method: "POST", body: JSON.stringify({ email, status, access_until: until }) });
}
async function addMember(email: string, name: string | null) {
  await call("/members/add", { method: "POST", body: JSON.stringify({ email, name: name ?? "" }) });
}

type Row = { id: number; email: string; full_name: string | null; status: string; access_type: string | null; current_period_end: string | Date | null };
export type Desired = { status: "active"; until: string | null } | { status: "inactive" };

const dayIso = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())).toISOString();

/** Какъв достъп до AI Работилница трябва да има членът според таблото. */
export function desiredFor(m: Row, ccfUntil: Date | null): Desired | null {
  const end = m.current_period_end ? new Date(m.current_period_end) : null;
  let d: Desired | null = null;
  if (["removal_required", "churned"].includes(m.status)) d = { status: "inactive" };
  else if (m.status === "cancelling") d = { status: "active", until: end ? dayIso(end) : null };
  else if (m.access_type === "prepaid" && ["active", "invite_pending"].includes(m.status)) d = { status: "active", until: end ? dayIso(end) : null };
  else if (["active", "invite_pending", "payment_problem", "free", "lifetime"].includes(m.status)) d = { status: "active", until: null };
  if (!d) return null;
  // Ученичка от менторството с действащ достъп: не спираме и не скъсяваме достъпа ѝ преди края на менторството.
  if (ccfUntil && ccfUntil.getTime() > Date.now()) {
    if (d.status === "inactive") return { status: "active", until: dayIso(ccfUntil) };
    if (d.until && new Date(d.until) < ccfUntil) return { status: "active", until: dayIso(ccfUntil) };
  }
  return d;
}

const sameDay = (a: string | null, b: string | null) => (a ? a.slice(0, 10) : null) === (b ? b.slice(0, 10) : null);

/** Какво трябва да се промени за един член. null = нищо. */
export function planFor(d: Desired | null, ws: WsMember | undefined): { action: "deactivate" | "activate" | "add" | "until"; until: string | null } | null {
  if (!d) return null;
  if (d.status === "inactive") return ws && ws.status === "active" ? { action: "deactivate", until: null } : null;
  if (!ws) return { action: "add", until: d.until };
  if (ws.status !== "active") return { action: "activate", until: d.until };
  if (!sameDay(ws.access_until, d.until)) return { action: "until", until: d.until };
  return null;
}

async function ccfMap(): Promise<Map<string, Date>> {
  const rows = await db().sql<{ email: string }>`SELECT LOWER(email) AS email FROM ccf_students
                                                  WHERE workshop_added_at IS NOT NULL AND workshop_removed_at IS NULL`;
  const until = ccfWorkshopUntil();
  return new Map(rows.map((r) => [r.email, until]));
}

const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("bg-BG", { timeZone: "UTC" }) : "");
export function planText(p: { action: string; until: string | null }): string {
  switch (p.action) {
    case "deactivate": return "спира достъпа";
    case "add": return p.until ? `добавя с достъп до ${fmt(p.until)}` : "добавя с активен достъп";
    case "activate": return p.until ? `включва достъпа до ${fmt(p.until)}` : "включва достъпа";
    default: return p.until ? `слага край на достъпа ${fmt(p.until)}` : "маха крайната дата (постоянен достъп)";
  }
}

export type PlanRow = { id: number; email: string; name: string | null; status: string; action: string; until: string | null; text: string; ws: string };

/** Сравнява таблото с AI Работилница. Нищо не променя. */
export async function workshopPlan(): Promise<PlanRow[]> {
  const [ws, ccf, members] = await Promise.all([
    listWorkshop(),
    ccfMap(),
    db().sql<Row>`SELECT id, email, full_name, status, access_type, current_period_end FROM members WHERE is_demo = FALSE`,
  ]);
  const out: PlanRow[] = [];
  for (const m of members) {
    const email = m.email.trim().toLowerCase();
    const w = ws.get(email);
    const p = planFor(desiredFor(m, ccf.get(email) ?? null), w);
    if (p) out.push({ id: Number(m.id), email, name: m.full_name, status: m.status, action: p.action, until: p.until, text: planText(p),
      ws: w ? `${w.status === "active" ? "активен" : "неактивен"}${w.access_until ? ` до ${fmt(w.access_until)}` : ""}` : "няма го" });
  }
  return out;
}

async function event(memberId: number, text: string, type = "workshop_sync") {
  await db().sql`INSERT INTO member_events (member_id, event_type, description, actor) VALUES (${memberId}, ${type}, ${text}, ${"system"})`;
}

async function apply(row: { id: number; email: string; name: string | null }, p: { action: string; until: string | null }) {
  if (p.action === "add") { try { await addMember(row.email, row.name); } catch { /* може вече да съществува */ } }
  await setAccess(row.email, p.action === "deactivate" ? "inactive" : "active", p.action === "deactivate" ? null : p.until);
  await event(row.id, `AI Работилница: ${planText(p)} (автоматично)`);
}

/** Прилага промените. Спира след timeBudgetMs, останалото се прави при следващото пускане. */
export async function workshopApply(timeBudgetMs = 20000): Promise<{ done: number; failed: number; left: number; errors: string[] }> {
  const start = Date.now();
  const plan = await workshopPlan();
  let done = 0, failed = 0;
  const errors: string[] = [];
  for (const r of plan) {
    if (Date.now() - start > timeBudgetMs) break;
    try { await apply(r, r); done++; }
    catch (err) {
      failed++;
      const msg = (err as Error).message.slice(0, 200);
      errors.push(`${r.email}: ${msg}`);
      const seen = await db().sql`SELECT 1 FROM member_events WHERE member_id = ${r.id} AND event_type = 'workshop_error'
                                  AND created_at > NOW() - INTERVAL '1 day' LIMIT 1`;
      if (!seen.length) await event(r.id, `AI Работилница: не успях да ${planText(r)} (${msg})`, "workshop_error");
    }
  }
  return { done, failed, left: plan.length - done - failed, errors };
}

/** Един член, веднага след промяна на статуса (от Stripe или от бутон). Грешка не спира останалата работа. */
export async function workshopSyncMember(memberId: number): Promise<void> {
  if (!workshopAuto()) return;
  try {
    const rows = await db().sql<Row>`SELECT id, email, full_name, status, access_type, current_period_end FROM members WHERE id = ${memberId} AND is_demo = FALSE`;
    if (!rows.length) return;
    const m = rows[0];
    const email = m.email.trim().toLowerCase();
    const ccf = await ccfMap();
    const d = desiredFor(m, ccf.get(email) ?? null);
    if (!d) return;
    const ws = await listWorkshop(8000);
    const p = planFor(d, ws.get(email));
    if (p) await apply({ id: Number(m.id), email, name: m.full_name }, p);
  } catch {
    // Часовата проверка ще опита отново.
  }
}
