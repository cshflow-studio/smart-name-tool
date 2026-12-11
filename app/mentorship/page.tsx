import Link from "next/link";
import { requireAdmin } from "@/lib/auth";
import { listCcfStudents, workshopUntil } from "@/lib/ccf";
import { fmtDate } from "@/lib/status";
import { ccfToggleWorkshop, ccfSaveNote, ccfDelete, ccfAddManual, ccfToggleWorkshopRemoved } from "@/app/actions";
import Wave from "@/components/Wave";

export const dynamic = "force-dynamic";

const SYM: Record<string, string> = { GBP: "£", EUR: "€", USD: "$" };
const money = (minor: number | null, cur: string | null) =>
  minor == null ? "—" : `${SYM[cur ?? ""] ?? ""}${(minor / 100).toLocaleString("bg-BG", { maximumFractionDigits: 2 })}`;

export default async function MentorshipPage() {
  await requireAdmin();
  const students = await listCcfStudents();
  const until = process.env.CCF_PROMO_UNTIL ? new Date(process.env.CCF_PROMO_UNTIL) : null;
  const promoNow = until ? Date.now() < until.getTime() : false;
  const paidList = students.filter((s) => s.amount_minor != null && s.first_paid_at);
  const add = (m: Record<string, number>, cur: string | null, v: number) => { const k = (cur ?? "GBP").toUpperCase(); m[k] = (m[k] ?? 0) + v; };
  const collected: Record<string, number> = {};
  const pending: Record<string, number> = {};
  const byType: Record<string, Record<string, number>> = { promo: {}, full: {}, addon: {} };
  for (const s of paidList) {
    const a = s.amount_minor as number;
    const got = a + (s.installments === 2 && s.second_paid_at ? a : 0);
    add(collected, s.currency, got);
    add(byType[s.price_type === "promo" || s.price_type === "addon" ? s.price_type : "full"], s.currency, got);
    if (s.installments === 2 && !s.second_paid_at) add(pending, s.currency, a);
  }
  const fmtSum = (m: Record<string, number>) => { const e = Object.entries(m).filter(([, v]) => v > 0); return e.length ? e.map(([c, v]) => money(v, c)).join(" + ") : money(0, "GBP"); };
  const wsEnd = workshopUntil();
  const now = Date.now();
  const wsEnded = now > wsEnd.getTime();
  const inviteSoon = !wsEnded && wsEnd.getTime() - now <= 7 * 86400000;
  const wsDate = wsEnd.toLocaleDateString("bg-BG", { timeZone: "Europe/London", dateStyle: "medium" });
  const tasks = (s: (typeof students)[number]) => {
    const t: string[] = [];
    if (!s.workshop_added_at && !s.workshop_removed_at) t.push("добави я в AI Работилница");
    if (s.workshop_added_at && !s.workshop_removed_at && !s.is_member) {
      if (wsEnded) t.push("махни я от AI Работилница (4-те седмици свършиха и не е членка на „Творя с AI“)");
      else if (inviteSoon) t.push(`покани я в „Творя с AI“ с пробната седмица (достъпът ѝ до AI Работилница свършва на ${wsDate})`);
    }
    if (s.systeme_error) t.push("Systeme.io не я е записал в курса");
    if (s.failed_payment_at && !s.second_paid_at) t.push("втората вноска не мина");
    return t;
  };
  const todo = students.filter((s) => tasks(s).length > 0);

  return (
    <main className="wrap">
      <p><Link href="/" className="btn sm">← Всички членове</Link></p>
      <h1>Менторска програма<small>Creative Cash Flow · „Ръка за ръка“</small></h1>
      <Wave />

      <div className="panel" style={{ marginTop: 0 }}>
        <div className="muted" style={{ fontSize: 12, letterSpacing: ".08em", textTransform: "uppercase" }}>Менторска програма · събрани досега</div>
        <div style={{ font: "800 34px/1.1 var(--title)", color: "var(--raspberry)", margin: "6px 0 10px" }}>{fmtSum(collected)}</div>
        <ul style={{ margin: 0 }}>
          <li>Очаквани втори вноски: <b>{fmtSum(pending)}</b></li>
          <li>Промо цена: {fmtSum(byType.promo)} · Пълна цена: {fmtSum(byType.full)} · Само менторство: {fmtSum(byType.addon)}</li>
        </ul>
        <p className="muted" style={{ marginBottom: 0 }}>Сумите са платените суми от Stripe, преди таксите на Stripe и без върнати плащания.</p>
      </div>

      <div className="panel">
        <b>Ученички: {students.length}</b> · с 1 вноска: {students.filter((s) => s.installments === 1).length} · с 2 вноски: {students.filter((s) => s.installments === 2).length} · станали членки на „Творя с AI“: {students.filter((s) => s.is_member).length}
        <p className="muted" style={{ marginBottom: 0 }}>
          Цена в момента: <b>{promoNow ? "промо" : "пълна"}</b>{until ? ` · промото ${promoNow ? "свършва" : "свърши"} на ${until.toLocaleString("bg-BG", { timeZone: "Europe/London", dateStyle: "medium", timeStyle: "short" })} ч. английско време` : " · няма зададен край на промото"}.
          Бутони: /go/ccf-1 (една вноска) и /go/ccf-2 (две вноски).
          {" "}AI Работилница за менторството: до {wsDate}{wsEnded ? " (свърши)" : ""}.
        </p>
      </div>

      {todo.length > 0 && (
        <div className="panel" style={{ borderColor: "#E4707F" }}>
          <b>Изисква действие: {todo.length}</b>
          <ul style={{ marginBottom: 0 }}>
            {todo.map((s) => (
              <li key={s.id}>
                {s.full_name ?? s.email}:{" "}
                {tasks(s).join(", ")}
              </li>
            ))}
          </ul>
        </div>
      )}

      <details className="panel">
        <summary><b>Добави ученичка ръчно</b> <span className="muted">(платила извън автоматичните линкове)</span></summary>
        <form action={ccfAddManual} style={{ display: "grid", gap: 8, marginTop: 10, maxWidth: 520 }}>
          <input name="email" type="email" required placeholder="Имейл" />
          <input name="name" placeholder="Име и фамилия" />
          <div className="tools" style={{ gap: 8, flexWrap: "wrap" }}>
            <select name="price_type" defaultValue="promo"><option value="promo">Промо цена</option><option value="full">Пълна цена</option><option value="addon">Само менторство</option></select>
            <select name="installments" defaultValue="1"><option value="1">1 вноска</option><option value="2">2 вноски</option></select>
          </div>
          <div className="tools" style={{ gap: 8, flexWrap: "wrap" }}>
            <input name="amount" inputMode="decimal" placeholder="Платена сума, напр. 197" style={{ flex: 1 }} />
            <select name="currency" defaultValue="GBP"><option value="GBP">£</option><option value="EUR">€</option><option value="USD">$</option></select>
            <input name="paid_at" type="date" />
          </div>
          <label><input type="checkbox" name="second_paid" /> Втората вноска също е платена</label>
          <label><input type="checkbox" name="tag" defaultChecked /> Запиши я в Creative Cash Flow (таг в Systeme.io и имейл за менторството)</label>
          <textarea name="notes" placeholder="Бележка, напр. през кой линк е платила" />
          <button className="btn sm">Добави</button>
        </form>
      </details>

      {students.length === 0 && <p className="muted">Още няма ученички. Ще се появят тук след първото плащане.</p>}

      {students.map((s) => (
        <div key={s.id} className="panel">
          <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
            <div><b>{s.full_name ?? "Без име"}</b><div className="muted">{s.email}</div></div>
            <div className="muted">{s.price_type === "promo" ? "Промо цена" : s.price_type === "addon" ? "Само менторство (има курса)" : "Пълна цена"} · {s.installments === 2 ? "2 вноски" : "1 вноска"} · {money(s.amount_minor, s.currency)}{s.installments === 2 ? " първа вноска" : ""}</div>
          </div>
          <ul style={{ margin: "10px 0" }}>
            <li>Записана: {fmtDate(s.created_at)}{s.cohort ? ` · поток ${s.cohort}` : ""}</li>
            {s.installments === 2 && <li>Втора вноска: {s.second_paid_at ? `платена на ${fmtDate(s.second_paid_at)}` : s.failed_payment_at ? `неуспешна на ${fmtDate(s.failed_payment_at)}` : "предстои"}</li>}
            <li>Creative Cash Flow (Systeme.io): {s.systeme_tagged_at ? `записана на ${fmtDate(s.systeme_tagged_at)}` : s.systeme_error ? `грешка: ${s.systeme_error}` : "чака"}</li>
            <li>AI Работилница: {s.workshop_removed_at ? `махната на ${fmtDate(s.workshop_removed_at)}` : s.workshop_added_at ? `добавена на ${fmtDate(s.workshop_added_at)} · ${s.is_member ? "остава, защото е членка" : `достъп до ${wsDate}`}` : "още не е добавена"}</li>
            <li>„Творя с AI“: {s.is_member ? "членка ✓" : "не е членка"}</li>
          </ul>
          <div className="tools" style={{ gap: 8, flexWrap: "wrap" }}>
            <form action={ccfToggleWorkshop}>
              <input type="hidden" name="id" value={s.id} />
              <button className="btn sm">{s.workshop_added_at ? "Махни отметката за AI Работилница" : "Отбележи: добавена в AI Работилница"}</button>
            </form>
            {s.workshop_added_at && (
              <form action={ccfToggleWorkshopRemoved}>
                <input type="hidden" name="id" value={s.id} />
                <button className="btn sm">{s.workshop_removed_at ? "Върни: още има достъп" : "Отбележи: махната от AI Работилница"}</button>
              </form>
            )}
          </div>
          <form action={ccfSaveNote} style={{ marginTop: 10 }}>
            <input type="hidden" name="id" value={s.id} />
            <textarea name="notes" defaultValue={s.notes ?? ""} placeholder="Бележка" />
            <button className="btn sm">Запази бележката</button>
          </form>
          <details style={{ marginTop: 8 }}>
            <summary className="muted">Изтриване</summary>
            <form action={ccfDelete} className="tools">
              <input type="hidden" name="id" value={s.id} />
              <input name="confirm" placeholder="Напиши ИЗТРИЙ" autoComplete="off" style={{ border: "1.5px solid var(--line)", borderRadius: 10, padding: "6px 10px" }} />
              <button className="btn sm">Изтрий записа</button>
            </form>
          </details>
        </div>
      ))}
    </main>
  );
}
