import { NextResponse } from "next/server";
import { createHash, timingSafeEqual } from "node:crypto";
import { db } from "@/lib/db";
import { tagActionRequired } from "@/lib/systeme";
import { syncSubscription, backfillLastPayment, ACCOUNTS, accountConfigured, type AccountKey } from "@/lib/stripe-sync";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function authorized(req: Request): boolean {
  const expected = process.env.CRON_SECRET;
  const got = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!expected || !got) return false;
  const a = createHash("sha256").update(expected).digest();
  const b = createHash("sha256").update(got).digest();
  return timingSafeEqual(a, b);
}

/** Дневна проверка: сверява всички активни абонаменти със Stripe и хваща пропуснати известия. */
export async function POST(req: Request) {
  if (!authorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const byLabel = Object.fromEntries(Object.entries(ACCOUNTS).map(([k, v]) => [v.label, k as AccountKey]));
  const rows = await db().sql<{ stripe_subscription_id: string; stripe_account: string }>`
    SELECT stripe_subscription_id, stripe_account FROM members
    WHERE stripe_subscription_id IS NOT NULL AND is_demo = FALSE AND status NOT IN ('churned')`;
  let ok = 0, failed = 0, skipped = 0;
  for (const r of rows) {
    const acc = byLabel[r.stripe_account];
    if (!acc || !accountConfigured(acc)) { skipped++; continue; }
    try { await syncSubscription(r.stripe_subscription_id, undefined, acc); ok++; } catch { failed++; }
  }
  // Членове без записано плащане (пропуснато invoice.paid): дописваме последното плащане от Stripe.
  const noPay = await db().sql<{ stripe_subscription_id: string; stripe_account: string }>`
    SELECT stripe_subscription_id, stripe_account FROM members
    WHERE stripe_subscription_id IS NOT NULL AND is_demo = FALSE AND last_payment_at IS NULL
      AND subscription_status = 'active' AND status NOT IN ('churned', 'removal_required')`;
  let backfilled = 0;
  for (const r of noPay) {
    const acc = byLabel[r.stripe_account];
    if (!acc || !accountConfigured(acc)) continue;
    try { if (await backfillLastPayment(r.stripe_subscription_id, acc)) backfilled++; } catch { failed++; }
  }
  // Еднократно платили: след крайната дата → „За премахване“ и известие.
  const expired = await db().sql<{ id: number; email: string; full_name: string | null; current_period_end: string }>`
    UPDATE members SET status = 'removal_required', updated_at = NOW()
    WHERE access_type = 'prepaid' AND is_demo = FALSE AND status IN ('active', 'cancelling') AND current_period_end < NOW()
    RETURNING id, email, full_name, current_period_end`;
  for (const m of expired) {
    await db().sql`INSERT INTO member_events (member_id, event_type, description, actor)
                   VALUES (${m.id}, 'status_changed', ${"Еднократният достъп изтече: Активен → За премахване"}, 'system')`;
    if (process.env.SYSTEME_API_KEY) {
      try { await tagActionRequired(m.email, m.full_name); } catch { /* известието не е задължително */ }
    }
  }
  return NextResponse.json({ checked: rows.length, ok, failed, skipped, prepaidExpired: expired.length, backfilled });
}
