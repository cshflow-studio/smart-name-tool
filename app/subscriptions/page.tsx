import Link from "next/link";
import { requireAdmin } from "@/lib/auth";
import { listMembers } from "@/lib/members";
import { STATUS, fmtDate } from "@/lib/status";
import { listSubscriptionsByEmail, ACCOUNTS, accountConfigured, type AccountKey } from "@/lib/stripe-sync";
import { relinkSubscription } from "@/app/actions";
import Wave from "@/components/Wave";

export const dynamic = "force-dynamic";

const CHECK = ["removal_required", "payment_problem", "cancelling"];
const STRIPE_LABEL: Record<string, string> = {
  active: "активен", trialing: "пробен период", past_due: "просрочено плащане", unpaid: "неплатен",
  canceled: "прекратен", incomplete: "незавършен", incomplete_expired: "незавършен, изтекъл", paused: "на пауза",
};

/** Проверка: членове „За премахване“, „Проблем с плащането“ и „Прекратява се“ с друг абонамент в Stripe на същия имейл. Само чете от Stripe. */
export default async function SubscriptionsCheckPage() {
  await requireAdmin();
  const byLabel = Object.fromEntries(Object.entries(ACCOUNTS).map(([k, v]) => [v.label, k as AccountKey]));
  const members = (await listMembers()).filter((m) => !m.is_demo && CHECK.includes(m.status) && m.stripe_account);
  const rows = await Promise.all(members.map(async (m) => {
    const acc = byLabel[m.stripe_account as string];
    if (!acc || !accountConfigured(acc)) return { m, subs: null, error: "акаунтът не е настроен" };
    try {
      const subs = await listSubscriptionsByEmail(acc, m.email);
      return { m, subs, error: null };
    } catch (err) {
      return { m, subs: null, error: (err as Error).message.slice(0, 160) };
    }
  }));
  const found = rows.filter((r) => r.subs?.some((s) => s.id !== r.m.stripe_subscription_id && ["active", "trialing"].includes(s.status)));

  return (
    <main className="wrap">
      <p><Link href="/" className="btn sm">← Всички членове</Link></p>
      <h1>Проверка на абонаментите<small>друг действащ абонамент на същия имейл</small></h1>
      <Wave />
      <div className="panel" style={{ marginTop: 0 }}>
        <b>Проверени членове: {rows.length}</b> · с друг действащ абонамент: <b>{found.length}</b>
        <p className="muted" style={{ marginBottom: 0 }}>
          Проверявам членовете със статус „За премахване“, „Проблем с плащането“ и „Прекратява се“. Таблото само чете от Stripe.
          Бутонът „Свържи“ сменя абонамента само в таблото. В Stripe, Systeme.io и Skool нищо не се променя.
        </p>
      </div>

      {rows.map(({ m, subs, error }) => {
        const others = (subs ?? []).filter((s) => s.id !== m.stripe_subscription_id);
        const live = others.filter((s) => ["active", "trialing"].includes(s.status));
        return (
          <div key={m.id} className="panel" style={live.length ? { borderColor: "#E4707F" } : undefined}>
            <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
              <div><b><Link href={`/members/${m.id}`}>{m.full_name ?? "Без име"}</Link></b><div className="muted">{m.email} · член {m.id}</div></div>
              <div className="muted">{STATUS[m.status]?.label ?? m.status} · {m.stripe_account}</div>
            </div>
            <ul style={{ margin: "10px 0" }}>
              <li>Свързан с: {m.stripe_subscription_id ?? "—"} ({STRIPE_LABEL[m.subscription_status ?? ""] ?? m.subscription_status ?? "—"})</li>
              {error && <li>Не мога да проверя в Stripe: {error}</li>}
              {subs && !others.length && <li>Друг абонамент на този имейл няма.</li>}
              {others.map((s) => (
                <li key={s.id}>
                  Друг абонамент: {s.id} · {STRIPE_LABEL[s.status] ?? s.status} · {s.amount} · създаден {fmtDate(s.created)} · клиент {s.customer}
                  {["active", "trialing"].includes(s.status) && (
                    <form action={relinkSubscription} style={{ display: "inline", marginLeft: 8 }}>
                      <input type="hidden" name="id" value={m.id} />
                      <input type="hidden" name="sub" value={s.id} />
                      <button className="btn sm">Свържи члена с този абонамент</button>
                    </form>
                  )}
                </li>
              ))}
            </ul>
          </div>
        );
      })}
      {!rows.length && <p className="muted">Няма членове за проверка.</p>}
    </main>
  );
}
