"use client";
import { currentAmount, activeDiscount, type Member } from "@/lib/status";

const SYM: Record<string, string> = { GBP: "£", EUR: "€", USD: "$" };
const money = (minor: number, cur: string) =>
  `${SYM[cur] ?? ""}${(minor / 100).toLocaleString("bg-BG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${SYM[cur] ? "" : " " + cur}`;

/** Месечен приход на академията „Творя с AI“: абонаментите в AI Cashflow и в Клуб за растеж (Dressed Boxes). Годишните се делят на 12. Валутите не се смесват. */
export default function RevenueStrip({ members }: { members: Member[] }) {
  const live = members.filter((m) => ["AI Cashflow", "Dressed Boxes"].includes(m.stripe_account ?? "") && m.access_type === "stripe" && m.amount_minor && m.currency &&
    ["active", "invite_pending", "cancelling", "payment_problem"].includes(m.status));
  // В пробен период още не плащат: не влизат в прихода, показват се отделно.
  const trials = live.filter((m) => m.subscription_status === "trialing");
  const subs = live.filter((m) => m.subscription_status !== "trialing");
  const sum = (list: Member[]) => {
    const out: Record<string, number> = {};
    for (const m of list) {
      const amt = (currentAmount(m) ?? 0) as number;
      const monthly = m.billing_interval === "year" ? amt / 12 : amt;
      out[m.currency as string] = (out[m.currency as string] ?? 0) + monthly;
    }
    return out;
  };
  const fmt = (o: Record<string, number>) => {
    const keys = Object.keys(o).sort();
    return keys.length ? keys.map((k) => money(Math.round(o[k]), k)).join(" + ") : "0";
  };
  const all = sum(subs);
  const cancelling = subs.filter((m) => m.status === "cancelling");
  const problem = subs.filter((m) => m.status === "payment_problem");
  const monthlyCount = subs.filter((m) => m.billing_interval !== "year").length;
  const yearlyCount = subs.length - monthlyCount;
  const aicf = subs.filter((m) => m.stripe_account === "AI Cashflow");
  const club = subs.filter((m) => m.stripe_account === "Dressed Boxes");
  const discounted = subs.filter((m) => activeDiscount(m));
  const prepaid = members.filter((m) => m.access_type === "prepaid" && ["active", "cancelling"].includes(m.status));
  return (
    <div className="panel" style={{ marginTop: 0, marginBottom: 14, display: "flex", flexWrap: "wrap", gap: "10px 28px", alignItems: "baseline" }}>
      <div>
        <div className="muted" style={{ fontSize: 13 }}>Творя с AI · месечен приход</div>
        <div style={{ fontFamily: "'Unbounded',sans-serif", fontWeight: 800, fontSize: 24, color: "var(--raspberry)" }}>{fmt(all)}</div>
      </div>
      <div>
        <div className="muted" style={{ fontSize: 13 }}>Плащащи членове</div>
        <div style={{ fontWeight: 800, fontSize: 20 }}>{subs.length} <span className="muted" style={{ fontSize: 13, fontWeight: 600 }}>({monthlyCount} месечни, {yearlyCount} годишни)</span></div>
      </div>
      <div className="muted" style={{ fontSize: 13, lineHeight: 1.5 }}>
        Прекратяват се: {cancelling.length} · {fmt(sum(cancelling))}<br />
        Проблем с плащането: {problem.length} · {fmt(sum(problem))}
      </div>
      <div className="muted" style={{ fontSize: 13, lineHeight: 1.5 }}>
        Нови абонаменти (AI Cashflow): {aicf.length} · {fmt(sum(aicf))}<br />
        Клуб за растеж (Dressed Boxes): {club.length} · {fmt(sum(club))}<br />
        Платили еднократно за година: {prepaid.length}, без месечна сума<br />
        С отстъпка в момента: {discounted.length}{discounted.length ? ` · плащат ${fmt(sum(discounted))}` : ""}<br />
        В пробен период: {trials.length}{trials.length ? ` · след първото плащане ${fmt(sum(trials))}` : ""}
      </div>
      <div className="muted" style={{ fontSize: 12, flexBasis: "100%" }}>Годишните планове са разделени на 12. Членовете с отстъпка (напр. BLACK50) са с реално платената сума, докато отстъпката важи. После влизат с пълната цена.</div>
    </div>
  );
}
