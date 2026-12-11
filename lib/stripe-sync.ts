import "server-only";
import Stripe from "stripe";
import { db } from "./db";
import type { Status } from "./status";
import { tagNewMember, tagActionRequired } from "./systeme";

/* eslint-disable @typescript-eslint/no-explicit-any */

export const AICF_ACCOUNT = "AI Cashflow";
export const DB_ACCOUNT = "Dressed Boxes";

export type AccountKey = "aicf" | "db";

/**
 * Двата Stripe акаунта.
 * aicf: „Творя с AI“, нови членове получават приветствен имейл и покана за Skool.
 * db: „Клуб за растеж с Цвети“ на Dressed Boxes, само четене: без имейл, без покана, без промени в Stripe.
 */
export const ACCOUNTS: Record<AccountKey, { label: string; keyEnv: string; productsEnv: string; defaultProducts: string[]; welcome: boolean; source: string; defaultPlan: string }> = {
  aicf: { label: AICF_ACCOUNT, keyEnv: "STRIPE_AICF_SECRET_KEY", productsEnv: "TVORIA_PRODUCT_IDS", defaultProducts: [], welcome: true, source: "Stripe Checkout", defaultPlan: "Творя с AI" },
  db: {
    label: DB_ACCOUNT, keyEnv: "STRIPE_DB_SECRET_KEY", productsEnv: "CLUB_PRODUCT_IDS",
    defaultProducts: ["prod_PStpVv2RCwnltA", "prod_T3mrlkoStXl7FK", "prod_TLhBUHQyGJAiA4", "prod_TMnYrzTVAylE5f"],
    welcome: false, source: "Клуб за растеж (Systeme.io)", defaultPlan: "Клуб за растеж",
  },
};

const clients: Partial<Record<AccountKey, Stripe>> = {};

/** Stripe клиент за акаунта (ограничен ключ само за четене). */
export function stripeFor(acc: AccountKey): Stripe {
  const ready = clients[acc];
  if (ready) return ready;
  const key = process.env[ACCOUNTS[acc].keyEnv];
  if (!key) throw new Error(`${ACCOUNTS[acc].keyEnv} липсва.`);
  const opts: Record<string, unknown> = { maxNetworkRetries: 2, timeout: 20000 };
  // Само за локални тестове с фалшив Stripe сървър.
  if (process.env.STRIPE_API_HOST_FOR_TESTS) {
    const [host, port] = process.env.STRIPE_API_HOST_FOR_TESTS.split(":");
    Object.assign(opts, { host, port: Number(port), protocol: "http" });
  }
  const c = new Stripe(key, opts as any);
  clients[acc] = c;
  return c;
}

export function aicfStripe(): Stripe {
  return stripeFor("aicf");
}

export function accountConfigured(acc: AccountKey): boolean {
  return Boolean(process.env[ACCOUNTS[acc].keyEnv]);
}

/** Продуктите, които следим в акаунта. Събития за други продукти (курсове, вноски) се пропускат. */
function productsFor(acc: AccountKey): string[] {
  const list = (process.env[ACCOUNTS[acc].productsEnv] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return list.length ? list : ACCOUNTS[acc].defaultProducts;
}

const iso = (sec: number | null | undefined) => (sec ? new Date(sec * 1000).toISOString() : null);

type SubInfo = {
  subscriptionId: string;
  customerId: string;
  email: string | null;
  name: string | null;
  stripeStatus: string;
  cancelAtPeriodEnd: boolean;
  periodEnd: string | null;
  amountMinor: number | null;
  currency: string | null;
  interval: string | null;
  planName: string | null;
  productId: string | null;
};

async function loadSubscription(acc: AccountKey, subscriptionId: string): Promise<SubInfo> {
  const sub: any = await stripeFor(acc).subscriptions.retrieve(subscriptionId, {
    expand: ["customer", "items.data.price.currency_options"],
  });
  return toInfo(acc, sub);
}

function toInfo(acc: AccountKey, sub: any): SubInfo {
  const item = sub.items?.data?.[0];
  const price = item?.price ?? {};
  const currency: string | null = sub.currency ?? price.currency ?? null;
  const amount: number | null =
    (currency && price.currency_options?.[currency]?.unit_amount) ?? price.unit_amount ?? null;
  const customer = typeof sub.customer === "object" ? sub.customer : null;
  const periodEnd = item?.current_period_end ?? sub.current_period_end ?? null;
  return {
    subscriptionId: sub.id,
    customerId: typeof sub.customer === "string" ? sub.customer : customer?.id,
    email: customer?.email ?? null,
    name: customer?.name ?? null,
    stripeStatus: sub.status,
    cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end || sub.cancel_at),
    // Приключил абонамент: реалната крайна дата. Прекратяващ се: датата, на която спира. Иначе: следващото плащане.
    periodEnd: iso(sub.ended_at ?? (sub.cancel_at && sub.cancel_at_period_end === false ? sub.cancel_at : periodEnd)),
    amountMinor: amount,
    currency: currency ? currency.toUpperCase() : null,
    interval: price.recurring?.interval ?? null,
    planName: price.nickname ?? `${ACCOUNTS[acc].defaultPlan} · ${price.recurring?.interval === "year" ? "годишен" : "месечен"}`,
    productId: typeof price.product === "string" ? price.product : price.product?.id ?? null,
  };
}

function statusFor(acc: AccountKey, info: SubInfo, current: { status: string; skool_status: string } | null): Status {
  switch (info.stripeStatus) {
    case "active":
    case "trialing":
      if (info.cancelAtPeriodEnd) return "cancelling";
      // Клуб за растеж: хората вече са в Skool, покана не се праща.
      if (acc === "db") return "active";
      if (!current || current.skool_status === "not_invited") return "invite_pending";
      return "active";
    case "past_due":
    case "unpaid":
    case "paused":
      return "payment_problem";
    case "canceled":
    case "incomplete_expired":
      return current?.skool_status === "removed" || current?.status === "churned" ? "churned" : "removal_required";
    default:
      return (current?.status as Status) ?? "invite_pending";
  }
}

const LABEL: Record<string, string> = {
  active: "Активен", invite_pending: "Чака покана", cancelling: "Прекратява се", payment_problem: "Проблем с плащането",
  removal_required: "За премахване", churned: "Напуснал",
};

async function addEvent(memberId: number, type: string, text: string, data?: unknown) {
  await db().sql`INSERT INTO member_events (member_id, event_type, description, actor, data)
                 VALUES (${memberId}, ${type}, ${text}, ${"stripe"}, ${data ? JSON.stringify(data) : null}::jsonb)`;
}

/**
 * Синхронизира един абонамент от Stripe към дашборда.
 * Винаги чете актуалното състояние от Stripe, затова редът на събитията няма значение.
 */
export async function syncSubscription(
  subscriptionId: string,
  hint?: PayHint,
  acc: AccountKey = "aicf",
  preloaded?: any,
  opts?: { replace?: boolean; note?: string },
): Promise<{ memberId: number | null; skipped?: string }> {
  const info = preloaded ? toInfo(acc, preloaded) : await loadSubscription(acc, subscriptionId);
  const cfg = ACCOUNTS[acc];
  const products = productsFor(acc);
  if (products.length && (!info.productId || !products.includes(info.productId))) {
    return { memberId: null, skipped: "друг продукт" };
  }
  // Stripe понякога праща invoice.paid, докато абонаментът още е „incomplete“. Платената фактура значи, че е активен.
  if (info.stripeStatus === "incomplete" && hint?.paidAt) info.stripeStatus = "active";
  if (info.stripeStatus === "incomplete") return { memberId: null, skipped: "плащането не е завършено" };
  if (!info.email) return { memberId: null, skipped: "няма имейл" };

  const sql = db().sql;
  const email = info.email.trim().toLowerCase();
  const autoInvite = cfg.welcome && process.env.SKOOL_AUTO_INVITE === "true";

  const found = await sql<{ id: number; status: string; skool_status: string; stripe_subscription_id: string | null; access_type: string | null; stripe_account: string | null; subscription_status: string | null }>`
    SELECT id, status, skool_status, stripe_subscription_id, access_type, stripe_account, subscription_status FROM members
    WHERE stripe_subscription_id = ${info.subscriptionId} OR LOWER(email) = ${email}
    ORDER BY (stripe_subscription_id = ${info.subscriptionId}) DESC NULLS LAST LIMIT 1`;
  let current = found[0] ?? null;

  const ENDED = ["churned", "removal_required"];
  const LIVE = ["active", "trialing"];
  let replacedNote = "";

  // Един имейл, два абонамента в един акаунт (напр. отменен пробен период и ново плащане с код):
  // член се свързва с нов абонамент само ако текущият вече не действа. Събития от другия абонамент
  // се записват в историята и не сменят статуса, края на достъпа и следващото плащане.
  if (current && current.stripe_subscription_id && current.stripe_subscription_id !== info.subscriptionId &&
      (!current.stripe_account || current.stripe_account === cfg.label) && !opts?.replace) {
    const incomingLive = LIVE.includes(info.stripeStatus);
    const currentLive = LIVE.includes(current.subscription_status ?? "") && !ENDED.includes(current.status);
    if (!incomingLive) {
      const seen = await sql`SELECT 1 FROM member_events WHERE member_id = ${current.id} AND event_type = 'other_subscription'
                             AND data->>'subscription' = ${info.subscriptionId} AND data->>'status' = ${info.stripeStatus} LIMIT 1`;
      if (!seen.length) await addEvent(Number(current.id), "other_subscription",
        `Друг абонамент на същия имейл (${info.subscriptionId}): ${info.stripeStatus}. Членът остава свързан с ${current.stripe_subscription_id}.`,
        { subscription: info.subscriptionId, status: info.stripeStatus });
      return { memberId: Number(current.id), skipped: "събитие от друг абонамент" };
    }
    if (currentLive) {
      await sql`UPDATE members SET flag_double_billing = TRUE, updated_at = NOW() WHERE id = ${current.id}`;
      const seen = await sql`SELECT 1 FROM member_events WHERE member_id = ${current.id} AND event_type = 'double_billing'
                             AND data->>'subscription' = ${info.subscriptionId} LIMIT 1`;
      if (!seen.length) await addEvent(Number(current.id), "double_billing",
        `Двоен абонамент: ${current.stripe_subscription_id} и ${info.subscriptionId} действат едновременно. Провери да не плаща два пъти.`,
        { subscription: info.subscriptionId });
      return { memberId: Number(current.id), skipped: "двоен абонамент" };
    }
    replacedNote = `Свързан с новия абонамент ${info.subscriptionId} (старият ${current.stripe_subscription_id} вече не действа)`;
  }
  if (opts?.replace && current && current.stripe_subscription_id !== info.subscriptionId) {
    replacedNote = opts.note ?? `Свързан с абонамент ${info.subscriptionId}`;
  }

  // Текущият абонамент спира или не плаща: ако същият имейл има друг действащ абонамент, членът минава към него.
  // Само при известие от Stripe (hint е подаден). Дневната проверка не сменя абонаменти сама.
  if (!opts?.replace && hint !== undefined && current && current.stripe_subscription_id === info.subscriptionId && !LIVE.includes(info.stripeStatus)) {
    const other = await findLiveSubscription(acc, email, info.subscriptionId).catch(() => null);
    if (other) {
      return syncSubscription(other, undefined, acc, undefined, { replace: true,
        note: `Свързан с новия абонамент ${other} (старият ${info.subscriptionId} е ${info.stripeStatus})` });
    }
  }

  // Един имейл, два акаунта: не пренаписваме член, който има действащ абонамент в другия акаунт.
  if (current && current.stripe_subscription_id && current.stripe_subscription_id !== info.subscriptionId &&
      current.stripe_account && current.stripe_account !== cfg.label && !ENDED.includes(current.status)) {
    const incomingLive = ["active", "trialing", "past_due", "unpaid"].includes(info.stripeStatus);
    if (incomingLive) {
      await sql`UPDATE members SET flag_double_billing = TRUE, updated_at = NOW() WHERE id = ${current.id}`;
      const already = await sql`SELECT 1 FROM member_events WHERE member_id = ${current.id} AND event_type = 'double_billing'
                                AND data->>'subscription' = ${info.subscriptionId} LIMIT 1`;
      if (!already.length) await addEvent(Number(current.id), "double_billing", `Плаща и през ${cfg.label} (${info.planName ?? ""}). Провери дали не плаща два пъти.`, { subscription: info.subscriptionId });
    }
    return { memberId: Number(current.id), skipped: "член с действащ абонамент в другия акаунт" };
  }

  let status = statusFor(acc, info, current);
  let skoolStatus = current?.skool_status ?? "not_invited";
  if (status === "invite_pending" && autoInvite) { skoolStatus = "invited"; status = "active"; }

  // Риск от двойно плащане: същият човек плаща и през Skool или през Клуб за растеж.
  const doubleBilling = Boolean(current && ["active", "cancelling", "payment_problem"].includes(status) && current.access_type === "skool_billing");

  // Нов човек или човек, който се връща с нов абонамент → приветствен имейл и покана (чрез тага в Systeme.io).
  const isNewSubscription = (!current || current.stripe_subscription_id !== info.subscriptionId) && !opts?.replace;
  const returning = Boolean(current && ENDED.includes(current.status));
  let memberId: number;
  if (!current && ENDED.includes(status)) return { memberId: null, skipped: "приключил абонамент, няма такъв член" };
  if (!current && acc === "db") skoolStatus = "joined";
  if (!current) {
    const ins = await sql<{ id: number }>`
      INSERT INTO members (full_name, email, member_type, status, plan_name, amount_minor, currency, billing_interval, source,
        access_type, stripe_account, stripe_customer_id, stripe_subscription_id, subscription_status, cancel_at_period_end,
        current_period_end, joined_at, last_payment_at, skool_status, skool_invite_sent_at)
      VALUES (${info.name}, ${email}, 'paid', ${status}, ${info.planName}, ${info.amountMinor}, ${info.currency}, ${info.interval},
        ${cfg.source}, 'stripe', ${cfg.label}, ${info.customerId}, ${info.subscriptionId}, ${info.stripeStatus},
        ${info.cancelAtPeriodEnd}, ${info.periodEnd}, ${acc === "db" ? iso(preloaded?.start_date ?? null) ?? new Date().toISOString() : new Date().toISOString()}, ${hint?.paidAt ?? null}, ${skoolStatus},
        ${skoolStatus === "invited" ? new Date().toISOString() : null})
      RETURNING id`;
    memberId = Number(ins[0].id);
    await addEvent(memberId, "subscription_started", `${acc === "db" ? "Добавен от Клуб за растеж (Dressed Boxes)" : info.stripeStatus === "trialing" ? `Пробен период до ${info.periodEnd ? new Date(info.periodEnd).toLocaleDateString("bg-BG") : "—"}, после` : "Нов абонамент"}: ${info.planName ?? ""} ${info.amountMinor ? (info.amountMinor / 100) + " " + info.currency : ""}`.trim());
    if (skoolStatus === "invited") await addEvent(memberId, "skool_invite_auto", "Поканата за Skool се изпраща автоматично (Zapier)");
  } else {
    memberId = Number(current.id);
    const statusChanged = current.status !== status;
    await sql`
      UPDATE members SET
        full_name = COALESCE(full_name, ${info.name}),
        status = ${status}, member_type = 'paid', plan_name = ${info.planName}, amount_minor = ${info.amountMinor},
        currency = ${info.currency}, billing_interval = ${info.interval}, access_type = 'stripe', stripe_account = ${cfg.label}, source = ${cfg.source},
        stripe_customer_id = ${info.customerId}, stripe_subscription_id = ${info.subscriptionId},
        subscription_status = ${info.stripeStatus}, cancel_at_period_end = ${info.cancelAtPeriodEnd},
        current_period_end = ${info.periodEnd},
        last_payment_at = COALESCE(${hint?.paidAt ?? null}::timestamptz, last_payment_at),
        failed_payment_at = CASE WHEN ${status} = 'payment_problem' THEN COALESCE(${hint?.failedAt ?? null}::timestamptz, failed_payment_at) ELSE failed_payment_at END,
        skool_status = ${skoolStatus},
        skool_invite_sent_at = CASE WHEN ${skoolStatus} = 'invited' AND skool_invite_sent_at IS NULL THEN NOW() ELSE skool_invite_sent_at END,
        flag_double_billing = flag_double_billing OR ${doubleBilling},
        updated_at = NOW()
      WHERE id = ${memberId}`;
    if (statusChanged && ["removal_required", "payment_problem"].includes(status) && process.env.SYSTEME_API_KEY) {
      try {
        await tagActionRequired(email, info.name);
        await addEvent(memberId, "admin_notified", `Известие до администратора: ${LABEL[status]}`);
      } catch (err) {
        await addEvent(memberId, "systeme_error", `Systeme.io: известието до администратора не тръгна (${(err as Error).message.slice(0, 150)})`);
      }
    }
    if (statusChanged) {
      const extra = status === "cancelling" && info.periodEnd ? `. Достъпът приключва на ${new Date(info.periodEnd).toLocaleDateString("bg-BG")}` : "";
      await addEvent(memberId, "status_changed", `Статус: ${LABEL[current.status] ?? current.status} → ${LABEL[status] ?? status}${extra}`);
    }
  }

  if (replacedNote) await addEvent(memberId, "subscription_relinked", `${replacedNote}, статус → ${LABEL[status] ?? status}`);

  if (cfg.welcome && isNewSubscription && process.env.SYSTEME_API_KEY && ["active", "invite_pending"].includes(status)) {
    try {
      const r = await tagNewMember(email, info.name, returning);
      await sql`UPDATE members SET systeme_contact_id = ${r.contactId} WHERE id = ${memberId}`;
      await addEvent(memberId, "systeme_tagged", r.tagged ? "Systeme.io: добавен таг „Творя с AI“ → приветствен имейл" : "Systeme.io: контактът вече има тага");
    } catch (err) {
      await addEvent(memberId, "systeme_error", `Systeme.io: грешка, приветственият имейл може да не е тръгнал (${(err as Error).message.slice(0, 150)})`);
    }
  }

  // Отстъпка (напр. код BLACK50): записваме реално платената сума и до кога важи. Плащане на пълна цена я изчиства.
  let discountNote = "";
  if (hint?.paidAt && hint.amountPaid != null && hint.subtotal) {
    if (hint.amountPaid < hint.subtotal) {
      const pct = Math.round(100 * (1 - hint.amountPaid / hint.subtotal));
      discountNote = ` (отстъпка ${pct}%)`;
      await sql`UPDATE members SET discount_minor = ${hint.amountPaid}, discount_until = ${hint.paidUntil ?? null},
                discount_label = ${`отстъпка ${pct}%`}, updated_at = NOW() WHERE id = ${memberId}`;
    } else {
      await sql`UPDATE members SET discount_minor = NULL, discount_until = NULL, discount_label = NULL WHERE id = ${memberId} AND discount_minor IS NOT NULL`;
    }
  }
  const paidMinor = hint?.amountPaid ?? info.amountMinor;
  if (hint?.paidAt) await addEvent(memberId, "payment_succeeded", `Успешно плащане ${paidMinor ? (paidMinor / 100) + " " + info.currency : ""}${discountNote}`.trim());
  if (hint?.failedAt) await addEvent(memberId, "payment_failed", `Неуспешно плащане${hint.reason ? ": " + hint.reason : ""}`);
  return { memberId };
}

/** Извлича абонамента от различните видове събития. */
export function subscriptionIdFromEvent(event: Stripe.Event): string | null {
  const o: any = event.data.object;
  switch (event.type) {
    case "checkout.session.completed":
      return o.mode === "subscription" ? (typeof o.subscription === "string" ? o.subscription : o.subscription?.id ?? null) : null;
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
    case "customer.subscription.paused":
    case "customer.subscription.resumed":
      return o.id;
    case "invoice.paid":
    case "invoice.payment_failed":
    case "invoice.payment_action_required": {
      const s = o.parent?.subscription_details?.subscription ?? o.subscription ?? null;
      return typeof s === "string" ? s : s?.id ?? null;
    }
    default:
      return null;
  }
}

/** Действащ (active/trialing) абонамент за продуктите на акаунта по имейл, различен от exceptId. Само чете от Stripe. */
export async function findLiveSubscription(acc: AccountKey, email: string, exceptId?: string): Promise<string | null> {
  const subs = await listSubscriptionsByEmail(acc, email);
  const live = subs.filter((s) => s.id !== exceptId && ["active", "trialing"].includes(s.status));
  return live[0]?.id ?? null;
}

/** Всички абонаменти за продуктите на акаунта по имейл (през всички клиенти с този имейл). Само чете от Stripe. */
export async function listSubscriptionsByEmail(acc: AccountKey, email: string): Promise<{ id: string; status: string; customer: string; created: string | null; amount: string }[]> {
  const stripe = stripeFor(acc);
  const products = productsFor(acc);
  const out: { id: string; status: string; customer: string; created: string | null; amount: string }[] = [];
  const customers = await stripe.customers.list({ email: email.trim().toLowerCase(), limit: 10 });
  for (const c of customers.data) {
    const subs = await stripe.subscriptions.list({ customer: c.id, status: "all", limit: 20 });
    for (const s of subs.data as any[]) {
      const price = s.items?.data?.[0]?.price;
      const productId = typeof price?.product === "string" ? price.product : price?.product?.id;
      if (products.length && (!productId || !products.includes(productId))) continue;
      out.push({ id: s.id, status: s.status, customer: c.id, created: iso(s.created),
        amount: price?.unit_amount != null ? `${price.unit_amount / 100} ${String(s.currency ?? price.currency).toUpperCase()}/${price.recurring?.interval ?? ""}` : "" });
    }
  }
  return out;
}

export type PayHint = { paidAt?: string; failedAt?: string; reason?: string; amountPaid?: number; subtotal?: number; paidUntil?: string | null };

function hintFromInvoice(o: any, at: number): PayHint {
  const end = o.lines?.data?.[0]?.period?.end ?? o.period_end ?? null;
  return { paidAt: new Date(at * 1000).toISOString(), amountPaid: o.amount_paid, subtotal: o.subtotal ?? undefined, paidUntil: iso(end) };
}

/** Член без записано плащане: чете последната фактура на абонамента и записва плащането (и отстъпката, ако има). */
export async function backfillLastPayment(subscriptionId: string, acc: AccountKey): Promise<boolean> {
  const sub: any = await stripeFor(acc).subscriptions.retrieve(subscriptionId, { expand: ["latest_invoice"] });
  const inv = sub.latest_invoice;
  if (!inv || typeof inv === "string" || inv.status !== "paid" || !(inv.amount_paid > 0)) return false;
  await syncSubscription(subscriptionId, hintFromInvoice(inv, inv.status_transitions?.paid_at ?? inv.created), acc);
  return true;
}

export function hintFromEvent(event: Stripe.Event): PayHint {
  const o: any = event.data.object;
  if (event.type === "invoice.paid" && (o.amount_paid ?? 0) > 0) return hintFromInvoice(o, event.created);
  if (event.type === "invoice.payment_failed") {
    return { failedAt: new Date(event.created * 1000).toISOString(), reason: o.last_finalization_error?.message ?? undefined };
  }
  return {};
}

/**
 * Еднократно добавяне на членовете от Клуб за растеж: чете действащите абонаменти за продуктите на клуба.
 * Само чете от Stripe. Не праща имейли и покани.
 */
export async function importClubMembers(): Promise<{ found: number; added: number; updated: number; skipped: number; failed: number }> {
  const products = productsFor("db");
  const stats = { found: 0, added: 0, updated: 0, skipped: 0, failed: 0 };
  for (const status of ["active", "past_due", "trialing", "unpaid"] as const) {
    for await (const sub of stripeFor("db").subscriptions.list({ status, limit: 100, expand: ["data.customer"] }) as any) {
      const productId = sub.items?.data?.[0]?.price?.product;
      const pid = typeof productId === "string" ? productId : productId?.id;
      if (!pid || !products.includes(pid)) continue;
      stats.found++;
      try {
        const before = await db().sql`SELECT 1 FROM members WHERE stripe_subscription_id = ${sub.id} LIMIT 1`;
        const r = await syncSubscription(sub.id, undefined, "db", sub);
        if (r.skipped) stats.skipped++;
        else if (before.length) stats.updated++;
        else stats.added++;
      } catch {
        stats.failed++;
      }
    }
  }
  return stats;
}
