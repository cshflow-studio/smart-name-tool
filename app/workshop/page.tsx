import Link from "next/link";
import { requireAdmin } from "@/lib/auth";
import { STATUS, type Status } from "@/lib/status";
import { workshopPlan, workshopAuto, workshopConfigured, type PlanRow } from "@/lib/workshop";
import { workshopApplyNow } from "@/app/actions";
import Wave from "@/components/Wave";

export const dynamic = "force-dynamic";

const ORDER: Record<string, number> = { deactivate: 0, until: 1, activate: 2, add: 3 };

export default async function WorkshopPage() {
  await requireAdmin();
  const configured = workshopConfigured();
  let plan: PlanRow[] = [];
  let error: string | null = null;
  if (configured) {
    try { plan = (await workshopPlan()).sort((a, b) => (ORDER[a.action] ?? 9) - (ORDER[b.action] ?? 9)); }
    catch (err) { error = (err as Error).message; }
  }
  return (
    <main className="wrap">
      <p><Link href="/" className="btn sm">← Всички членове</Link></p>
      <h1>AI Работилница<small>достъп според таблото</small></h1>
      <Wave />
      <div className="panel" style={{ marginTop: 0 }}>
        {!configured && <p style={{ margin: 0 }}>Връзката не е настроена. В Netlify добави WORKSHOP_ADMIN_KEY (админ ключът на AI Работилница).</p>}
        {configured && (
          <>
            <b>Автоматично: {workshopAuto() ? "включено, всеки час" : "изключено"}</b>
            <p className="muted" style={{ marginBottom: 0 }}>
              Правила: действащ член има активен достъп. „Прекратява се“ има достъп до края на платения период. „За премахване“ и „Напуснал“ губят достъпа.
              Ученичките от менторството с действащ достъп не се спират. {workshopAuto() ? "" : "Автоматичното се включва с WORKSHOP_SYNC=true в Netlify."}
            </p>
          </>
        )}
      </div>
      {error && <div className="panel" style={{ borderColor: "#E4707F" }}>Не мога да прочета AI Работилница: {error}. Опитай пак след минута, сървърът може да се събужда.</div>}
      {configured && !error && (
        <div className="panel">
          <b>Предстоящи промени: {plan.length}</b>
          {plan.length === 0 && <p className="muted" style={{ marginBottom: 0 }}>AI Работилница съвпада с таблото.</p>}
          {plan.length > 0 && (
            <>
              <ul>
                {plan.map((r) => (
                  <li key={r.id}>
                    <Link href={`/members/${r.id}`}>{r.name ?? r.email}</Link> · {r.email} · {STATUS[r.status as Status]?.label ?? r.status} · в Работилницата: {r.ws} → <b>{r.text}</b>
                  </li>
                ))}
              </ul>
              <form action={workshopApplyNow}><button className="btn">Приложи промените сега</button></form>
            </>
          )}
        </div>
      )}
    </main>
  );
}
