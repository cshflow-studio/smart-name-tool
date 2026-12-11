import Link from "next/link";
import { notFound } from "next/navigation";
import { requireAdmin } from "@/lib/auth";
import { getMember, getEvents } from "@/lib/members";
import { STATUS, SKOOL_LABEL, ACCESS_TYPES, actionsFor, fmtDate, priceText, nextPayment, accessEnd } from "@/lib/status";
import { memberAction, saveNote, deleteMember } from "@/app/actions";
import Wave from "@/components/Wave";

export const dynamic = "force-dynamic";

function Btn({ id, kind, label, enabled, primary }: { id: number; kind: string; label: string; enabled: boolean; primary?: boolean }) {
  return (
    <form action={memberAction}>
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="kind" value={kind} />
      <button className={`btn sm ${primary ? "primary" : ""}`} disabled={!enabled}>{label}</button>
    </form>
  );
}

export default async function MemberPage({ params }: { params: Promise<{ id: string }> }) {
  await requireAdmin();
  const id = Number((await params).id);
  if (!Number.isInteger(id)) notFound();
  const m = await getMember(id);
  if (!m) notFound();
  const events = await getEvents(id);
  const actions = actionsFor(m);
  const st = STATUS[m.status];
  const stripeBase = "https://dashboard.stripe.com";

  return (
    <main className="wrap">
      <p><Link href="/" className="btn sm">← Всички членове</Link></p>
      <h1>{m.full_name || "Без име"}<small>{m.email}</small></h1>
      <Wave />
      <p><span className="pill" style={{ background: st?.bg, color: st?.fg }}>{st?.label ?? m.status}</span></p>
      {m.status === "cancelling" && <div className="endbox">Достъпът приключва на: {fmtDate(m.current_period_end)}</div>}
      {m.status === "removal_required" && <div className="removebox">Премахнете достъпа от Skool</div>}
      {actions.map((a, i) => <div key={i} className={`todo ${a.urgent ? "u" : ""}`}>{a.text}</div>)}

      <div className="cbtns" style={{ marginTop: 14 }}>
        {m.stripe_customer_id && !m.is_demo && (
          <a className="btn sm" target="_blank" rel="noreferrer" href={`${stripeBase}/customers/${encodeURIComponent(m.stripe_customer_id)}`}>Отвори в Stripe</a>
        )}
        <a className="btn sm" target="_blank" rel="noreferrer" href="https://systeme.io/dashboard/contacts">Отвори в Systeme.io</a>
        <a className="btn sm" target="_blank" rel="noreferrer" href="https://www.skool.com/tvoria-s-ai/-/members">Отвори в Skool</a>
        <Btn id={m.id} kind="invite" label="Отбележи покана" enabled={m.skool_status === "not_invited"} />
        <Btn id={m.id} kind="joined" label="Отбележи, че е влязъл" enabled={["not_invited", "invited"].includes(m.skool_status)} />
        <Btn id={m.id} kind="removed" label="Отбележи като премахнат" enabled={m.status === "removal_required"} primary />
        {(m.flag_mismatch || m.flag_double_billing) && <Btn id={m.id} kind="resolve" label="Затвори предупреждението" enabled />}
      </div>

      <div className="panel">
        <h2 style={{ marginTop: 0 }}>Членство</h2>
        <dl className="kv">
          <dt>Вид достъп</dt><dd>{ACCESS_TYPES[m.access_type ?? ""] ?? "—"}</dd>
          <dt>План</dt><dd>{m.plan_name ?? "—"}</dd>
          <dt>Цена</dt><dd>{priceText(m)}</dd>
          <dt>Включен на</dt><dd>{fmtDate(m.joined_at)}</dd>
          <dt>Следващо плащане</dt><dd>{fmtDate(nextPayment(m))}</dd>
          <dt>Край на достъпа</dt><dd>{fmtDate(accessEnd(m))}</dd>
          <dt>Последно плащане</dt><dd>{fmtDate(m.last_payment_at)}</dd>
          <dt>Stripe акаунт</dt><dd>{m.stripe_account ?? "—"}{m.stripe_account === "Dressed Boxes" ? " (само четене; прекратяване през Systeme.io)" : ""}</dd>
          <dt>Stripe статус</dt><dd>{m.subscription_status ?? "—"}{m.cancel_at_period_end ? " · прекратяване в края на периода" : ""}</dd>
          <dt>Stripe Customer</dt><dd>{m.stripe_customer_id ?? "—"}</dd>
          <dt>Stripe абонамент</dt><dd>{m.stripe_subscription_id ?? "—"}</dd>
          <dt>Systeme.io контакт</dt><dd>{m.systeme_contact_id ?? "—"}</dd>
          <dt>Skool</dt><dd>{SKOOL_LABEL[m.skool_status] ?? m.skool_status}</dd>
          <dt>Покана изпратена</dt><dd>{fmtDate(m.skool_invite_sent_at)}</dd>
          <dt>Приел поканата</dt><dd>{m.skool_joined_at ? `Да, ${fmtDate(m.skool_joined_at)}` : "Не"}</dd>
          <dt>Източник</dt><dd>{m.source ?? "—"}</dd>
          <dt>Последна промяна</dt><dd>{fmtDate(m.updated_at)}</dd>
        </dl>
      </div>

      <div className="panel">
        <h2 style={{ marginTop: 0 }}>Бележки</h2>
        <form action={saveNote}>
          <input type="hidden" name="id" value={m.id} />
          <textarea name="note" defaultValue={m.notes ?? ""} placeholder="Добави бележка" maxLength={4000} />
          <p><button className="btn sm">Запази бележката</button></p>
        </form>
      </div>

      <div className="panel" id="history">
        <h2 style={{ marginTop: 0 }}>История</h2>
        {events.length === 0 && <p className="muted">Няма записи.</p>}
        <ul className="timeline">
          {events.map((e) => (
            <li key={e.id}>{e.description}<small>{fmtDate(e.created_at)} · {e.actor}</small></li>
          ))}
        </ul>
      </div>
      <div className="panel" style={{ borderColor: "#E4707F" }}>
        <h2 style={{ marginTop: 0 }}>Изтриване</h2>
        <p className="muted">Изтрива члена и цялата му история от дашборда, завинаги. Не променя нищо в Stripe, Systeme.io и Skool. Ползвай го за тестови записи или при искане за изтриване на лични данни.</p>
        <form action={deleteMember} className="tools">
          <input type="hidden" name="id" value={m.id} />
          <input name="confirm" placeholder="Напиши ИЗТРИЙ" autoComplete="off" style={{ border: "1.5px solid var(--line)", borderRadius: 10, padding: "6px 10px" }} />
          <button className="btn sm primary">Изтрий завинаги</button>
        </form>
      </div>
    </main>
  );
}
