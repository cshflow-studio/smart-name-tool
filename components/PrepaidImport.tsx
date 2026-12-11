"use client";
import { useActionState } from "react";
import { addPrepaidMembers, type PrepaidState } from "@/app/actions";

export default function PrepaidImport() {
  const [state, action, pending] = useActionState<PrepaidState, FormData>(addPrepaidMembers, {});
  return (
    <div className="panel">
      <h2 style={{ marginTop: 0 }}>Клуб за растеж: платили еднократно за 1 година</h2>
      <p className="muted">
        Постави редовете от таблицата, по един човек на ред: имейл, име (по желание), начална и крайна дата. Пример:
        <br />ivana@example.com	Ивана Петрова	1 Nov 2025	1 Nov 2026
        <br />Не праща имейли и покани. 14 дни преди края членът се появява в „Изисква действие“, а след крайната дата става „За премахване“.
      </p>
      <form action={action}>
        <textarea name="rows" rows={8} style={{ width: "100%", border: "1.5px solid var(--line)", borderRadius: 12, padding: 10, fontFamily: "inherit" }} />
        <p><button className="btn primary" disabled={pending}>{pending ? "Добавям…" : "Добави еднократните членове"}</button></p>
      </form>
      {state.ok && <p><b>{state.ok}</b></p>}
      {state.error && <p style={{ color: "#B81A4B" }}><b>{state.error}</b></p>}
      {state.problems?.length ? <ul>{state.problems.map((p, i) => <li key={i}>{p}</li>)}</ul> : null}
    </div>
  );
}
