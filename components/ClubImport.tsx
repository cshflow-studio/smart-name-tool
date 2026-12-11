"use client";
import { useActionState } from "react";
import { importClub, type ClubImportState } from "@/app/actions";

export default function ClubImport({ configured }: { configured: boolean }) {
  const [state, action, pending] = useActionState<ClubImportState>(importClub, {});
  return (
    <div className="panel">
      <h2 style={{ marginTop: 0 }}>Клуб за растеж (Dressed Boxes)</h2>
      <p className="muted">
        Чете действащите абонаменти за Клуб за растеж от Stripe на Dressed Boxes и ги добавя тук. Само чете: не праща имейли и покани
        и не променя нищо в Stripe. Можеш да го пуснеш повече от веднъж, дублиране няма.
      </p>
      {!configured && <p className="muted"><b>Липсва STRIPE_DB_SECRET_KEY в Netlify.</b></p>}
      <form action={action}>
        <button className="btn primary" disabled={!configured || pending}>{pending ? "Чета от Stripe…" : "Добави членовете от Клуб за растеж"}</button>
      </form>
      {state.ok && <p><b>{state.ok}</b></p>}
      {state.error && <p style={{ color: "#B81A4B" }}><b>{state.error}</b></p>}
    </div>
  );
}
