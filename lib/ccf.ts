import "server-only";
import { db } from "./db";

/* eslint-disable @typescript-eslint/no-explicit-any */

const list = (v?: string) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

/** Линковете за плащане на менторството (номера plink_...). */
export function ccfLinks() {
  const promo = list(process.env.CCF_PROMO_PLINKS);
  const full = list(process.env.CCF_FULL_PLINKS);
  // Само менторството, за хора, които вече имат курса Creative Cash Flow (напр. £97).
  const addon = list(process.env.CCF_ADDON_PLINKS);
  return { promo, full, addon, all: [...promo, ...full, ...addon] };
}

export type CcfStudent = {
  id: number; email: string; full_name: string | null; cohort: string | null; price_type: string | null;
  installments: number; amount_minor: number | null; currency: string | null;
  first_paid_at: string | null; second_paid_at: string | null; failed_payment_at: string | null;
  systeme_tagged_at: string | null; systeme_error: string | null; workshop_added_at: string | null; workshop_removed_at: string | null;
  notes: string | null; created_at: string | null; is_member: boolean;
};

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v == null ? null : String(v));

export async function listCcfStudents(): Promise<CcfStudent[]> {
  const rows = await db().sql<Record<string, unknown>>`
    SELECT s.*, EXISTS (
      SELECT 1 FROM members m WHERE LOWER(m.email) = LOWER(s.email) AND m.is_demo = FALSE
        AND m.status IN ('active','invite_pending','cancelling','payment_problem')
    ) AS is_member
    FROM ccf_students s ORDER BY s.created_at DESC, s.id DESC`;
  return rows.map((r) => {
    const o: Record<string, unknown> = { ...r };
    for (const k of Object.keys(o)) if (o[k] instanceof Date) o[k] = iso(o[k]);
    o.id = Number(r.id);
    o.installments = Number(r.installments);
    o.amount_minor = r.amount_minor == null ? null : Number(r.amount_minor);
    o.is_member = Boolean(r.is_member);
    return o as unknown as CcfStudent;
  });
}

/** Записва ученичка след успешен checkout. Връща id и дали записът е нов. */
export async function upsertFromCheckout(session: any): Promise<{ id: number; created: boolean } | null> {
  const { promo, addon, all } = ccfLinks();
  const plink = typeof session.payment_link === "string" ? session.payment_link : session.payment_link?.id;
  if (!plink || !all.includes(plink)) return null;
  const email = String(session.customer_details?.email ?? session.customer_email ?? "").trim().toLowerCase();
  if (!email) return null;
  const name = session.customer_details?.individual_name ?? session.customer_details?.name ?? null;
  const sub = typeof session.subscription === "string" ? session.subscription : session.subscription?.id ?? null;
  const customer = typeof session.customer === "string" ? session.customer : session.customer?.id ?? null;
  const paid = session.payment_status === "paid" || session.payment_status === "no_payment_required";
  const rows = await db().sql<{ id: number; inserted: boolean }>`
    INSERT INTO ccf_students (email, full_name, cohort, price_type, installments, payment_link, checkout_session_id,
      stripe_customer_id, stripe_subscription_id, amount_minor, currency, first_paid_at)
    VALUES (${email}, ${name}, ${process.env.CCF_COHORT ?? null}, ${promo.includes(plink) ? "promo" : addon.includes(plink) ? "addon" : "full"},
      ${session.mode === "subscription" ? 2 : 1}, ${plink}, ${session.id}, ${customer}, ${sub},
      ${session.amount_total ?? null}, ${session.currency ? String(session.currency).toUpperCase() : null},
      ${paid ? new Date().toISOString() : null})
    ON CONFLICT (checkout_session_id) DO UPDATE SET updated_at = NOW()
    RETURNING id, (xmax = 0) AS inserted`;
  return { id: Number(rows[0].id), created: Boolean(rows[0].inserted) };
}

export async function markTagged(id: number, error?: string) {
  if (error) await db().sql`UPDATE ccf_students SET systeme_error = ${error.slice(0, 300)}, updated_at = NOW() WHERE id = ${id}`;
  else await db().sql`UPDATE ccf_students SET systeme_tagged_at = NOW(), systeme_error = NULL, updated_at = NOW() WHERE id = ${id}`;
}

/** Втора вноска или неуспешно плащане по абонамента с вноски. */
export async function recordInvoice(invoice: any, failed: boolean): Promise<boolean> {
  const s = invoice.parent?.subscription_details?.subscription ?? invoice.subscription ?? null;
  const sub = typeof s === "string" ? s : s?.id ?? null;
  if (!sub) return false;
  if (failed) {
    const r = await db().sql`UPDATE ccf_students SET failed_payment_at = NOW(), updated_at = NOW() WHERE stripe_subscription_id = ${sub} RETURNING id`;
    return r.length > 0;
  }
  if (invoice.billing_reason !== "subscription_cycle" || !(invoice.amount_paid > 0)) return false;
  const r = await db().sql`UPDATE ccf_students SET second_paid_at = COALESCE(second_paid_at, NOW()), failed_payment_at = NULL, updated_at = NOW()
                           WHERE stripe_subscription_id = ${sub} RETURNING id`;
  return r.length > 0;
}

/** Ръчно добавена ученичка (платила извън автоматичните линкове). */
export async function addManualStudent(d: { email: string; name: string | null; priceType: string; installments: number;
  amountMinor: number | null; currency: string; paidAt: string; secondPaid: boolean; notes: string | null }): Promise<number> {
  const key = `manual-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const rows = await db().sql<{ id: number }>`
    INSERT INTO ccf_students (email, full_name, cohort, price_type, installments, payment_link, checkout_session_id,
      amount_minor, currency, first_paid_at, second_paid_at, notes)
    VALUES (${d.email}, ${d.name}, ${process.env.CCF_COHORT ?? null}, ${d.priceType}, ${d.installments}, ${"manual"}, ${key},
      ${d.amountMinor}, ${d.currency}, ${d.paidAt}, ${d.secondPaid ? d.paidAt : null}, ${d.notes})
    RETURNING id`;
  return Number(rows[0].id);
}

/** Последният ден с достъп до AI Работилница за менторството (4 седмици от старта). */
export function workshopUntil(): Date {
  const v = process.env.CCF_WORKSHOP_UNTIL || "2026-12-13";
  return new Date(`${v}T23:59:59Z`);
}
