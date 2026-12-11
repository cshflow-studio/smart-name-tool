"use client";
import { useActionState } from "react";
import { login, setupAdmin, type FormState } from "@/app/actions";

export function LoginForm() {
  const [state, action, pending] = useActionState<FormState, FormData>(login, undefined);
  return (
    <form action={action}>
      <label>Имейл<input name="email" type="email" autoComplete="username" required defaultValue={state?.email} key={state?.email ?? "e"} /></label>
      <label>Парола<input name="password" type="password" autoComplete="current-password" required /></label>
      {state?.error && <div className="msg-err">{state.error}</div>}
      <button className="btn primary" disabled={pending}>{pending ? "Влизане…" : "Влез"}</button>
    </form>
  );
}

export function SetupForm() {
  const [state, action, pending] = useActionState<FormState, FormData>(setupAdmin, undefined);
  return (
    <form action={action}>
      <label>Код за настройка (SETUP_TOKEN)<input name="token" type="password" required /></label>
      <label>Имейл на администратор<input name="email" type="email" autoComplete="username" required defaultValue={state?.email} key={state?.email ?? "e"} /></label>
      <label>Нова парола (поне 12 знака)<input name="password" type="password" autoComplete="new-password" minLength={12} required /></label>
      <label>Повтори паролата<input name="password2" type="password" autoComplete="new-password" minLength={12} required /></label>
      {state?.error && <div className="msg-err">{state.error}</div>}
      {state?.ok && <div className="msg-ok">{state.ok} <a href="/login">Към входа →</a></div>}
      <button className="btn primary" disabled={pending}>{pending ? "Запазване…" : "Запази паролата"}</button>
    </form>
  );
}
