"use server";

import bcrypt from "bcryptjs";
import { createHash, timingSafeEqual } from "node:crypto";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { SESSION_COOKIE, signSession, sessionCookieOptions, allowedAdmins } from "@/lib/session";
import { ACCESS_TYPES } from "@/lib/status";
import { demoMembers } from "@/lib/demo";
import { addManualStudent, markTagged } from "@/lib/ccf";
import { applyTagByName } from "@/lib/systeme";

export type FormState = { error?: string; ok?: string; email?: string } | undefined;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function clientIp(): Promise<string> {
  const h = await headers();
  return (h.get("x-nf-client-connection-ip") ?? h.get("x-forwarded-for") ?? "").split(",")[0].trim();
}

function sameSecret(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

/* ---------------- Вход ---------------- */

export async function login(_: FormState, form: FormData): Promise<FormState> {
  const email = String(form.get("email") ?? "").trim().toLowerCase();
  const password = String(form.get("password") ?? "");
  const generic = { error: "Грешен имейл или парола.", email };
  if (!EMAIL_RE.test(email) || !password) return generic;

  const sql = db().sql;
  const [{ n }] = await sql<{ n: number }>`
    SELECT COUNT(*)::int AS n FROM login_attempts
    WHERE LOWER(email) = ${email} AND success = FALSE AND created_at > NOW() - INTERVAL '15 minutes'`;
  if (n >= 5) return { error: "Твърде много опити. Опитай пак след 15 минути.", email };

  let ok = false;
  if (allowedAdmins().includes(email)) {
    const rows = await sql<{ password_hash: string }>`SELECT password_hash FROM admin_users WHERE LOWER(email) = ${email}`;
    if (rows[0]) ok = await bcrypt.compare(password, rows[0].password_hash);
  }
  await sql`INSERT INTO login_attempts (email, ip, success) VALUES (${email}, ${await clientIp()}, ${ok})`;
  if (!ok) return generic;

  await sql`UPDATE admin_users SET last_login_at = NOW() WHERE LOWER(email) = ${email}`;
  await sql`INSERT INTO admin_audit_log (admin_email, action) VALUES (${email}, ${"login"})`;
  (await cookies()).set(SESSION_COOKIE, await signSession(email), sessionCookieOptions);
  redirect("/");
}

export async function logout(): Promise<void> {
  (await cookies()).delete(SESSION_COOKIE);
  redirect("/login");
}

/* ---------------- Първоначална настройка на парола ---------------- */

export async function setupAdmin(_: FormState, form: FormData): Promise<FormState> {
  const token = String(form.get("token") ?? "");
  const email = String(form.get("email") ?? "").trim().toLowerCase();
  const password = String(form.get("password") ?? "");
  const password2 = String(form.get("password2") ?? "");
  const expected = process.env.SETUP_TOKEN ?? "";

  if (!expected) return { error: "Настройката е изключена (липсва SETUP_TOKEN)." };
  if (!sameSecret(token, expected)) return { error: "Невалиден код за настройка.", email };
  if (!allowedAdmins().includes(email)) return { error: "Този имейл не е в списъка с администратори (ADMIN_EMAILS).", email };
  if (password.length < 12) return { error: "Паролата трябва да е поне 12 знака.", email };
  if (password !== password2) return { error: "Двете пароли не съвпадат.", email };

  const sql = db().sql;
  const existing = await sql`SELECT 1 FROM admin_users WHERE LOWER(email) = ${email}`;
  const hash = await bcrypt.hash(password, 12);

  if (existing.length) {
    // Възстановяване на забравена парола: позволено само с валиден SETUP_TOKEN от Netlify.
    await sql`UPDATE admin_users SET password_hash = ${hash} WHERE LOWER(email) = ${email}`;
    await sql`DELETE FROM login_attempts WHERE LOWER(email) = ${email} AND success = FALSE`;
    await sql`INSERT INTO admin_audit_log (admin_email, action) VALUES (${email}, ${"password_reset"})`;
    return { ok: "Новата парола е запазена. Вече можеш да влезеш." };
  }

  await sql`INSERT INTO admin_users (email, password_hash) VALUES (${email}, ${hash})`;
  await sql`INSERT INTO admin_audit_log (admin_email, action) VALUES (${email}, ${"admin_created"})`;
  return { ok: "Паролата е създадена. Вече можеш да влезеш." };
}

/* ---------------- Действия върху член ---------------- */

async function logEvent(memberId: number, type: string, description: string, actor: string, data?: unknown) {
  const sql = db().sql;
  await sql`INSERT INTO member_events (member_id, event_type, description, actor, data)
            VALUES (${memberId}, ${type}, ${description}, ${actor}, ${data ? JSON.stringify(data) : null}::jsonb)`;
}

async function audit(admin: string, action: string, memberId: number | null, details?: unknown) {
  const sql = db().sql;
  await sql`INSERT INTO admin_audit_log (admin_email, action, member_id, details)
            VALUES (${admin}, ${action}, ${memberId}, ${details ? JSON.stringify(details) : null}::jsonb)`;
}

function refresh(id?: number) {
  revalidatePath("/");
  if (id) revalidatePath(`/members/${id}`);
}

export async function memberAction(form: FormData): Promise<void> {
  const admin = await requireAdmin();
  const id = Number(form.get("id"));
  const kind = String(form.get("kind"));
  if (!Number.isInteger(id)) return;
  const sql = db().sql;
  const actor = `admin:${admin}`;

  if (kind === "invite") {
    await sql`UPDATE members SET skool_status = 'invited', skool_invite_sent_at = NOW(), updated_at = NOW()
              WHERE id = ${id} AND skool_status = 'not_invited'`;
    await logEvent(id, "skool_invite_marked", "Отбелязана покана в Skool", actor);
  } else if (kind === "joined") {
    await sql`UPDATE members SET skool_status = 'joined', skool_joined_at = NOW(),
                status = CASE WHEN status = 'invite_pending' THEN 'active' ELSE status END, updated_at = NOW()
              WHERE id = ${id} AND skool_status IN ('not_invited','invited')`;
    await logEvent(id, "skool_joined_marked", "Отбелязано: влязъл в Skool", actor);
  } else if (kind === "removed") {
    const rows = await sql`UPDATE members SET skool_status = 'removed', skool_removed_at = NOW(), status = 'churned', updated_at = NOW()
                           WHERE id = ${id} AND status = 'removal_required' RETURNING id`;
    if (!rows.length) return;
    await logEvent(id, "skool_removed_marked", "Отбелязано като премахнат от Skool → Напуснал", actor);
    const { workshopSyncMember } = await import("@/lib/workshop");
    await workshopSyncMember(id);
  } else if (kind === "resolve") {
    await sql`UPDATE members SET flag_mismatch = FALSE, flag_double_billing = FALSE, updated_at = NOW() WHERE id = ${id}`;
    await logEvent(id, "flag_resolved", "Предупреждението е прегледано и затворено", actor);
  } else {
    return;
  }
  await audit(admin, kind, id);
  refresh(id);
}

export async function saveNote(form: FormData): Promise<void> {
  const admin = await requireAdmin();
  const id = Number(form.get("id"));
  const note = String(form.get("note") ?? "").slice(0, 4000);
  if (!Number.isInteger(id)) return;
  await db().sql`UPDATE members SET notes = ${note}, updated_at = NOW() WHERE id = ${id}`;
  await logEvent(id, "note_updated", note ? `Бележка: ${note}` : "Бележката е изтрита", `admin:${admin}`);
  await audit(admin, "note_updated", id);
  refresh(id);
}

/* ---------------- Импорт от Skool CSV ---------------- */

export type ImportRow = { full_name: string; email: string; access: string };

export async function importMembers(rows: ImportRow[]): Promise<{ created: number; updated: number; skipped: number; flagged: number }> {
  const admin = await requireAdmin();
  const sql = db().sql;
  let created = 0, updated = 0, skipped = 0, flagged = 0;

  for (const r of rows.slice(0, 5000)) {
    const email = String(r.email ?? "").trim().toLowerCase();
    const name = String(r.full_name ?? "").trim().slice(0, 200) || null;
    const access = ACCESS_TYPES[r.access] ? r.access : "other";
    if (!EMAIL_RE.test(email)) { skipped++; continue; }

    const existing = await sql<{ id: number; access_type: string | null; status: string }>`
      SELECT id, access_type, status FROM members WHERE LOWER(email) = ${email}`;
    if (existing[0]) {
      const m = existing[0];
      const double = access === "skool_billing" && m.access_type === "stripe" && ["active", "payment_problem", "cancelling", "invite_pending"].includes(m.status);
      if (double) {
        await sql`UPDATE members SET flag_double_billing = TRUE, updated_at = NOW() WHERE id = ${m.id}`;
        flagged++;
      }
      await logEvent(m.id, "imported", `Импорт от Skool CSV: ${ACCESS_TYPES[access]}${double ? " (риск от двойно плащане)" : ""}`, `admin:${admin}`);
      updated++;
      continue;
    }

    const status = access === "free" || access === "other" ? "free" : access === "lifetime" ? "lifetime" : "active";
    const memberType = access === "free" || access === "other" ? "free" : access === "lifetime" ? "lifetime" : "paid";
    const source = access === "skool_billing" ? "Skool (стар абонамент)" : "Импорт от Skool CSV";
    const ins = await sql<{ id: number }>`
      INSERT INTO members (full_name, email, member_type, status, source, access_type, skool_status, skool_joined_at, joined_at)
      VALUES (${name}, ${email}, ${memberType}, ${status}, ${source}, ${access}, 'joined', NOW(), NOW())
      RETURNING id`;
    await logEvent(ins[0].id, "imported", `Импорт от Skool CSV: ${ACCESS_TYPES[access]}`, `admin:${admin}`);
    created++;
  }
  await audit(admin, "import_csv", null, { created, updated, skipped, flagged });
  refresh();
  return { created, updated, skipped, flagged };
}

/* ---------------- Примерни данни (само в тестов режим) ---------------- */

export async function loadDemo(): Promise<void> {
  const admin = await requireAdmin();
  if (process.env.DEMO_MODE !== "true") return;
  const sql = db().sql;
  for (const m of demoMembers()) {
    const ins = await sql<{ id: number }>`
      INSERT INTO members (full_name, email, member_type, status, plan_name, amount_minor, currency, billing_interval, source,
        access_type, stripe_account, stripe_customer_id, stripe_subscription_id, subscription_status, cancel_at_period_end,
        current_period_end, joined_at, last_payment_at, failed_payment_at, skool_status, skool_invite_sent_at, skool_joined_at,
        skool_removed_at, flag_mismatch, flag_double_billing, notes, is_demo)
      VALUES (${m.full_name}, ${m.email}, ${m.member_type}, ${m.status}, ${m.plan_name}, ${m.amount_minor}, ${m.currency},
        ${m.billing_interval}, ${m.source}, ${m.access_type}, ${m.stripe_account}, ${m.stripe_customer_id}, ${m.stripe_subscription_id},
        ${m.subscription_status}, ${m.cancel_at_period_end}, ${m.current_period_end}, ${m.joined_at}, ${m.last_payment_at},
        ${m.failed_payment_at}, ${m.skool_status}, ${m.skool_invite_sent_at}, ${m.skool_joined_at}, ${m.skool_removed_at},
        ${m.flag_mismatch}, ${m.flag_double_billing}, ${m.notes}, TRUE)
      ON CONFLICT DO NOTHING RETURNING id`;
    if (!ins[0]) continue;
    for (const e of m.events) {
      await sql`INSERT INTO member_events (member_id, event_type, description, actor, created_at)
                VALUES (${ins[0].id}, ${e.type}, ${e.text}, ${e.actor}, ${e.at})`;
    }
  }
  await audit(admin, "demo_loaded", null);
  refresh();
}

export async function clearDemo(): Promise<void> {
  const admin = await requireAdmin();
  if (process.env.DEMO_MODE !== "true") return;
  await db().sql`DELETE FROM members WHERE is_demo = TRUE`;
  await audit(admin, "demo_cleared", null);
  refresh();
}

/* ---------------- Изтриване на член (тестови записи или искане за изтриване на лични данни) ---------------- */

export async function deleteMember(form: FormData): Promise<void> {
  const admin = await requireAdmin();
  const id = Number(form.get("id"));
  const confirm = String(form.get("confirm") ?? "").trim().toUpperCase();
  if (!Number.isInteger(id) || confirm !== "ИЗТРИЙ") return;
  const rows = await db().sql`DELETE FROM members WHERE id = ${id} RETURNING id`;
  if (!rows.length) return;
  // В лога остава само номерът на записа, без лични данни.
  await audit(admin, "member_deleted", id);
  revalidatePath("/");
  redirect("/");
}

/* ---------------- Клуб за растеж (Dressed Boxes): еднократно добавяне ---------------- */

export type ClubImportState = { ok?: string; error?: string };

export async function importClub(_: ClubImportState): Promise<ClubImportState> {
  const admin = await requireAdmin();
  const { importClubMembers, accountConfigured } = await import("@/lib/stripe-sync");
  if (!accountConfigured("db")) return { error: "Липсва STRIPE_DB_SECRET_KEY в Netlify." };
  try {
    const r = await importClubMembers();
    await audit(admin, "import_club", null, r);
    refresh();
    return { ok: `Намерени: ${r.found}. Добавени: ${r.added}. Обновени: ${r.updated}. Пропуснати: ${r.skipped}. С грешка: ${r.failed}.` };
  } catch (err) {
    return { error: `Stripe на Dressed Boxes: ${(err as Error).message.slice(0, 200)}` };
  }
}

/* ---------------- Клуб за растеж: еднократно платили за 1 година ---------------- */

const MONTHS: Record<string, number> = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

/** Приема „1 Nov 2025“, „2025-11-01“ или „1.11.2025“. */
function parseDay(s: string): string | null {
  const t = s.trim();
  let m = t.match(/^(\d{1,2})\s+([A-Za-z]{3})[a-z]*\.?\s+(\d{4})$/);
  if (m && MONTHS[m[2].toLowerCase()] !== undefined) return new Date(Date.UTC(+m[3], MONTHS[m[2].toLowerCase()], +m[1], 12)).toISOString();
  m = t.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], 12)).toISOString();
  m = t.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})/);
  if (m) return new Date(Date.UTC(+m[3], +m[2] - 1, +m[1], 12)).toISOString();
  return null;
}

export type PrepaidState = { ok?: string; error?: string; problems?: string[] };

export async function addPrepaidMembers(_: PrepaidState, form: FormData): Promise<PrepaidState> {
  const admin = await requireAdmin();
  const text = String(form.get("rows") ?? "");
  const sql = db().sql;
  let added = 0, updated = 0;
  const problems: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const email = (line.match(/[^\s,;]+@[^\s,;]+\.[^\s,;]+/)?.[0] ?? "").toLowerCase();
    if (!email) { problems.push(`Без имейл: ${line.slice(0, 60)}`); continue; }
    const dates = [...line.matchAll(/\d{1,2}\s+[A-Za-z]{3,9}\.?\s+\d{4}|\d{4}-\d{2}-\d{2}|\d{1,2}\.\d{1,2}\.\d{4}/g)].map((x) => parseDay(x[0]));
    const start = dates[0] ?? null;
    const end = dates[1] ?? (start ? new Date(new Date(start).setUTCFullYear(new Date(start).getUTCFullYear() + 1)).toISOString() : null);
    if (!end) { problems.push(`Без дата: ${email}`); continue; }
    const cols = line.split(/\t/).map((c) => c.trim());
    const name = cols.length > 1 && cols[1] && !/@/.test(cols[1]) && !/еднократно/i.test(cols[1]) ? cols[1] : null;
    const expired = new Date(end).getTime() < Date.now();
    const status = expired ? "removal_required" : "active";

    const found = await sql<{ id: number; access_type: string | null; status: string; stripe_subscription_id: string | null }>`
      SELECT id, access_type, status, stripe_subscription_id FROM members WHERE LOWER(email) = ${email} LIMIT 1`;
    const cur = found[0];
    if (cur && cur.stripe_subscription_id && !["churned", "removal_required"].includes(cur.status)) {
      problems.push(`${email} вече има действащ абонамент, не го променям`);
      continue;
    }
    if (cur) {
      await sql`UPDATE members SET full_name = COALESCE(full_name, ${name}), member_type = 'paid', status = ${status},
                  plan_name = 'Клуб за растеж · 1 година', amount_minor = NULL, billing_interval = 'year',
                  source = 'Клуб за растеж (еднократно)', access_type = 'prepaid', stripe_account = 'Dressed Boxes',
                  joined_at = COALESCE(${start}::timestamptz, joined_at), current_period_end = ${end}, cancel_at_period_end = FALSE,
                  skool_status = CASE WHEN skool_status = 'removed' THEN skool_status ELSE 'joined' END, updated_at = NOW()
                WHERE id = ${cur.id}`;
      await logEvent(Number(cur.id), "prepaid_set", `Еднократно за 1 година, достъп до ${new Date(end).toLocaleDateString("bg-BG")}`, `admin:${admin}`);
      updated++;
    } else {
      const ins = await sql<{ id: number }>`
        INSERT INTO members (full_name, email, member_type, status, plan_name, billing_interval, source, access_type, stripe_account,
          current_period_end, joined_at, last_payment_at, skool_status)
        VALUES (${name}, ${email}, 'paid', ${status}, 'Клуб за растеж · 1 година', 'year', 'Клуб за растеж (еднократно)', 'prepaid',
          'Dressed Boxes', ${end}, ${start ?? new Date().toISOString()}, ${start}, 'joined')
        RETURNING id`;
      await logEvent(Number(ins[0].id), "prepaid_set", `Добавен: Клуб за растеж, еднократно за 1 година, достъп до ${new Date(end).toLocaleDateString("bg-BG")}`, `admin:${admin}`);
      added++;
    }
  }
  await audit(admin, "import_prepaid", null, { added, updated, problems: problems.length });
  refresh();
  if (!added && !updated && !problems.length) return { error: "Няма редове." };
  return { ok: `Добавени: ${added}. Обновени: ${updated}. С проблем: ${problems.length}.`, problems };
}

/* ---------------- Менторска програма Creative Cash Flow ---------------- */

export async function ccfToggleWorkshop(form: FormData): Promise<void> {
  const admin = await requireAdmin();
  const id = Number(form.get("id"));
  if (!Number.isInteger(id)) return;
  await db().sql`UPDATE ccf_students SET workshop_added_at = CASE WHEN workshop_added_at IS NULL THEN NOW() ELSE NULL END, updated_at = NOW() WHERE id = ${id}`;
  await audit(admin, "ccf_workshop_toggle", null, { student: id });
  revalidatePath("/mentorship");
}

export async function ccfSaveNote(form: FormData): Promise<void> {
  const admin = await requireAdmin();
  const id = Number(form.get("id"));
  if (!Number.isInteger(id)) return;
  await db().sql`UPDATE ccf_students SET notes = ${String(form.get("notes") ?? "").slice(0, 2000)}, updated_at = NOW() WHERE id = ${id}`;
  await audit(admin, "ccf_note", null, { student: id });
  revalidatePath("/mentorship");
}

export async function ccfDelete(form: FormData): Promise<void> {
  const admin = await requireAdmin();
  const id = Number(form.get("id"));
  if (!Number.isInteger(id) || String(form.get("confirm") ?? "").trim().toUpperCase() !== "ИЗТРИЙ") return;
  await db().sql`DELETE FROM ccf_students WHERE id = ${id}`;
  await audit(admin, "ccf_deleted", null, { student: id });
  revalidatePath("/mentorship");
}

export async function ccfAddManual(form: FormData): Promise<void> {
  const admin = await requireAdmin();
  const email = String(form.get("email") ?? "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return;
  const name = String(form.get("name") ?? "").trim() || null;
  const priceType = ["promo", "full", "addon"].includes(String(form.get("price_type"))) ? String(form.get("price_type")) : "full";
  const installments = String(form.get("installments")) === "2" ? 2 : 1;
  const amt = Number(String(form.get("amount") ?? "").replace(",", "."));
  const amountMinor = Number.isFinite(amt) && amt > 0 ? Math.round(amt * 100) : null;
  const currency = ["GBP", "EUR", "USD"].includes(String(form.get("currency"))) ? String(form.get("currency")) : "GBP";
  const d = String(form.get("paid_at") ?? "");
  const paidAt = /^\d{4}-\d{2}-\d{2}$/.test(d) ? new Date(d + "T12:00:00Z").toISOString() : new Date().toISOString();
  const id = await addManualStudent({ email, name, priceType, installments, amountMinor, currency, paidAt,
    secondPaid: form.get("second_paid") === "on", notes: String(form.get("notes") ?? "").trim().slice(0, 2000) || null });
  const tag = process.env.SYSTEME_CCF_TAG_NAME;
  if (form.get("tag") === "on" && tag && process.env.SYSTEME_API_KEY) {
    try { await applyTagByName(email, name, tag); await markTagged(id); }
    catch (err) { await markTagged(id, (err as Error).message); }
  }
  await audit(admin, "ccf_manual_add", null, { student: id, email });
  revalidatePath("/mentorship");
}

export async function ccfToggleWorkshopRemoved(form: FormData): Promise<void> {
  const admin = await requireAdmin();
  const id = Number(form.get("id"));
  if (!Number.isInteger(id)) return;
  await db().sql`UPDATE ccf_students SET workshop_removed_at = CASE WHEN workshop_removed_at IS NULL THEN NOW() ELSE NULL END, updated_at = NOW() WHERE id = ${id}`;
  await audit(admin, "ccf_workshop_removed_toggle", null, { student: id });
  revalidatePath("/mentorship");
}

/** Ръчна корекция: свързва члена с друг действащ абонамент в Stripe (само в таблото). */
export async function relinkSubscription(form: FormData): Promise<void> {
  const admin = await requireAdmin();
  const id = Number(form.get("id"));
  const sub = String(form.get("sub") ?? "").trim();
  if (!Number.isInteger(id) || !/^sub_[A-Za-z0-9]+$/.test(sub)) return;
  const rows = await db().sql<{ email: string; stripe_account: string | null }>`SELECT email, stripe_account FROM members WHERE id = ${id}`;
  if (!rows.length) return;
  const { ACCOUNTS, syncSubscription, listSubscriptionsByEmail } = await import("@/lib/stripe-sync");
  const acc = (Object.entries(ACCOUNTS).find(([, v]) => v.label === rows[0].stripe_account)?.[0] ?? "aicf") as "aicf" | "db";
  // Абонаментът трябва да е на същия имейл и да действа.
  const subs = await listSubscriptionsByEmail(acc, rows[0].email);
  const target = subs.find((s) => s.id === sub && ["active", "trialing"].includes(s.status));
  if (!target) return;
  await syncSubscription(sub, undefined, acc, undefined, { replace: true, note: `Ръчна корекция: свързан с новия абонамент ${sub}` });
  await audit(admin, "subscription_relinked", id, { subscription: sub });
  refresh(id);
  revalidatePath("/subscriptions");
}

/** AI Работилница: прилага промените от страницата /workshop. */
export async function workshopApplyNow(): Promise<void> {
  const admin = await requireAdmin();
  const { workshopApply } = await import("@/lib/workshop");
  const r = await workshopApply(20000);
  await audit(admin, "workshop_apply", null, r);
  revalidatePath("/workshop");
}
