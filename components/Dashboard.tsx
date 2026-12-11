"use client";

import RevenueStrip from "@/components/RevenueStrip";
import { useMemo, useState } from "react";
import Link from "next/link";
import Wave from "./Wave";
import { Icon } from "./Icons";
import {
  STATUS, STATUS_KEYS, SKOOL_LABEL, actionsFor, daysFromNow, fmtDate, priceText,
  nextPayment, accessEnd, type Member, type Status, type ActionItem,
} from "@/lib/status";
import { memberAction, loadDemo, clearDemo, logout } from "@/app/actions";

const AVC = ["#E4707F", "#E8913C", "#93A876", "#8A9463", "#F2A98F", "#B81A4B", "#3E2B36"];
function avColor(e: string) { let h = 0; for (const c of e) h = (h * 31 + c.charCodeAt(0)) >>> 0; return AVC[h % AVC.length]; }
function initials(n: string | null, e: string) {
  return (n || e).split(/[\s.@]/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("");
}
function ago(iso: string | null) {
  if (!iso) return "";
  const n = -daysFromNow(iso);
  return n <= 0 ? "днес" : n === 1 ? "вчера" : `преди ${n} дни`;
}

function renewLine(m: Member): { cls: string; text: string } {
  const n = m.current_period_end ? daysFromNow(m.current_period_end) : 0;
  switch (m.status) {
    case "cancelling": return { cls: n <= 7 ? "soon" : "", text: `Достъпът приключва на ${fmtDate(m.current_period_end)}` };
    case "payment_problem": return { cls: "warn", text: `Неуспешно плащане на ${fmtDate(m.failed_payment_at)}` };
    case "removal_required": return { cls: "warn", text: `Достъпът приключи на ${fmtDate(m.current_period_end)}` };
    case "churned": return { cls: "", text: `Премахнат от Skool на ${fmtDate(m.skool_removed_at)}` };
    case "lifetime": return { cls: "", text: "Без следващо плащане" };
    case "free": return { cls: "", text: "Без плащания" };
  }
  if (m.access_type === "skool_billing") return { cls: "", text: "Плаща през Skool" };
  if (m.subscription_status === "trialing") return { cls: n <= 1 ? "soon" : "", text: `Пробен период до ${fmtDate(m.current_period_end)}` };
  if (m.access_type === "prepaid") return { cls: n <= 14 ? "soon" : "", text: `Достъпът изтича на ${fmtDate(m.current_period_end)}` };
  if (!m.current_period_end) return { cls: "", text: "Няма данни за подновяване" };
  return { cls: "", text: n <= 0 ? "Подновява се днес" : `Подновява се след ${n} ${n === 1 ? "ден" : "дни"}` };
}

function ActionButton({ m, a }: { m: Member; a: ActionItem }) {
  if (!a.button) return null;
  const label = { invite: "Отбележи покана", joined: "Влязъл е", removed: "Отбележи като премахнат", resolve: "Прегледано" }[a.button];
  return (
    <form action={memberAction}>
      <input type="hidden" name="id" value={m.id} />
      <input type="hidden" name="kind" value={a.button} />
      <button className={`btn sm ${a.button === "removed" ? "primary" : ""}`}>{label}</button>
    </form>
  );
}

type Tab = "all" | "action" | "trial" | Status;

export default function Dashboard({ members, admin, demoMode }: { members: Member[]; admin: string; demoMode: boolean }) {
  const [tab, setTab] = useState<Tab>("all");
  const [q, setQ] = useState("");
  const [showFilters, setShowFilters] = useState(false);
  const [plan, setPlan] = useState("");
  const [source, setSource] = useState("");
  const [account, setAccount] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [sort, setSort] = useState("joined");

  const withActions = useMemo(() => members.map((m) => ({ m, a: actionsFor(m) })), [members]);
  const counts = useMemo(() => {
    const c: Record<string, number> = { all: members.length, action: withActions.filter((x) => x.a.length).length, trial: members.filter((m) => m.subscription_status === "trialing").length };
    for (const k of STATUS_KEYS) c[k] = members.filter((m) => m.status === k).length;
    return c;
  }, [members, withActions]);

  const plans = [...new Set(members.map((m) => m.plan_name).filter(Boolean))] as string[];
  const sources = [...new Set(members.map((m) => m.source).filter(Boolean))] as string[];
  const accounts = [...new Set(members.map((m) => m.stripe_account).filter(Boolean))] as string[];

  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const r = withActions.filter(({ m, a }) =>
      (tab === "all" || (tab === "action" ? a.length > 0 : tab === "trial" ? m.subscription_status === "trialing" : m.status === tab)) &&
      (!needle || `${m.full_name ?? ""} ${m.email}`.toLowerCase().includes(needle)) &&
      (!plan || m.plan_name === plan) && (!source || m.source === source) && (!account || m.stripe_account === account) &&
      (!from || (m.joined_at ?? "") >= from) && (!to || (m.joined_at ?? "").slice(0, 10) <= to));
    const key: Record<string, (m: Member) => string> = {
      name: (m) => m.full_name || m.email,
      next: (m) => nextPayment(m) || "9999",
      end: (m) => accessEnd(m) || "9999",
      joined: (m) => m.joined_at || "",
    };
    r.sort((x, y) => key[sort](x.m).localeCompare(key[sort](y.m), "bg"));
    if (sort === "joined") r.reverse();
    return r;
  }, [withActions, tab, q, plan, source, account, from, to, sort]);

  function exportCsv() {
    const cols: (keyof Member)[] = ["id", "full_name", "email", "status", "member_type", "plan_name", "amount_minor", "currency", "billing_interval",
      "source", "access_type", "stripe_account", "stripe_customer_id", "stripe_subscription_id", "subscription_status", "cancel_at_period_end",
      "current_period_end", "joined_at", "last_payment_at", "failed_payment_at", "skool_status", "skool_invite_sent_at", "skool_joined_at",
      "skool_removed_at", "notes", "updated_at"];
    const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const csv = [cols.join(","), ...shown.map(({ m }) => cols.map((c) => esc(m[c])).join(","))].join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8" }));
    a.download = `tvoria-members-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
  }

  const tabs: [Tab, string][] = [["all", "Всички"], ["action", "Изисква действие"], ["trial", "Пробен период"], ...STATUS_KEYS.map((k) => [k, STATUS[k].label] as [Tab, string])];

  return (
    <main className="wrap">
      <div className="top">
        <h1>Творя с AI<small>Членове на академията · админ панел</small></h1>
        <div className="tools">
          {demoMode && <span className="badge">ТЕСТОВ РЕЖИМ</span>}
          <form action={logout}><button className="btn sm" title={admin}>Изход</button></form>
        </div>
      </div>
      <Wave />

      <RevenueStrip members={members} />

      <div className="bar">
        <div className="pills">
          {tabs.map(([k, l]) => (
            <button key={k} className={`pill-tab ${k === "action" ? "alert" : ""} ${tab === k ? "on" : ""}`} onClick={() => setTab(k)}>
              {l} {counts[k] ?? 0}
            </button>
          ))}
        </div>
        <div className="tools">
          <button className="btn" onClick={() => setShowFilters((v) => !v)}>Филтър <Icon name="filter" /></button>
          <button className="btn" onClick={exportCsv}>Експорт <Icon name="export" /></button>
          <Link className="btn yellow" href="/import">ИМПОРТ</Link>
          <Link className="btn" href="/mentorship">МЕНТОРСКА ПРОГРАМА</Link>
          <Link className="btn" href="/subscriptions">ПРОВЕРИ АБОНАМЕНТИТЕ</Link>
          <Link className="btn" href="/workshop">AI РАБОТИЛНИЦА</Link>
        </div>
      </div>

      <input className="search" type="search" placeholder="Търси по име или имейл" value={q} onChange={(e) => setQ(e.target.value)} />

      {showFilters && (
        <div className="filters">
          <select value={plan} onChange={(e) => setPlan(e.target.value)}><option value="">Всички планове</option>{plans.map((p) => <option key={p}>{p}</option>)}</select>
          <select value={source} onChange={(e) => setSource(e.target.value)}><option value="">Всички източници</option>{sources.map((p) => <option key={p}>{p}</option>)}</select>
          <select value={account} onChange={(e) => setAccount(e.target.value)}><option value="">Всички Stripe акаунти</option>{accounts.map((p) => <option key={p}>{p}</option>)}</select>
          <label>Включен от <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
          <label>до <input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label>
          <select value={sort} onChange={(e) => setSort(e.target.value)}>
            <option value="joined">Сортирай: най-нови</option>
            <option value="name">Сортирай: име</option>
            <option value="next">Сортирай: следващо плащане</option>
            <option value="end">Сортирай: край на достъпа</option>
          </select>
        </div>
      )}

      {counts.action > 0 && tab !== "action" && (
        <button className="alertbar" onClick={() => setTab("action")}>
          <span><Icon name="alert" /> {counts.action} {counts.action === 1 ? "член изисква" : "членове изискват"} действие</span>
          <span>Виж →</span>
        </button>
      )}

      <div className="list">
        {shown.length === 0 && <div className="empty">{members.length === 0 ? "Още няма членове. Импортирай CSV от Skool" + (demoMode ? " или зареди примерни членове отдолу." : ".") : "Няма членове по тези филтри."}</div>}
        {shown.map(({ m, a }) => {
          const rl = renewLine(m);
          return (
            <div className="card" key={m.id}>
              <div className="chead">
                <div className="person">
                  <span className="av" style={{ background: avColor(m.email) }}>
                    {initials(m.full_name, m.email)}
                    <i className="sdot" style={{ background: STATUS[m.status]?.bg }} />
                  </span>
                  <div>
                    <div className="name">
                      {m.full_name || <span className="flag">Без име</span>}
                      <span className="pill" style={{ background: STATUS[m.status]?.bg, color: STATUS[m.status]?.fg }}>{STATUS[m.status]?.label ?? m.status}</span>
                    </div>
                    <div className="handle">{m.email}</div>
                  </div>
                </div>
                <div className="cbtns">
                  <Link className="btn sm" href={`/members/${m.id}#history`}>История <Icon name="history" /></Link>
                  <Link className="btn sm" href={`/members/${m.id}`}>Членство <Icon name="gear" /></Link>
                </div>
              </div>
              {m.notes && <p className="bio">{m.notes}</p>}
              <div className="meta">
                <div><Icon name="clock" />{m.last_payment_at ? `Последно плащане ${ago(m.last_payment_at)}` : "Без плащания"}</div>
                <div><Icon name="tag" />{priceText(m)}</div>
                <div><Icon name="cal" />Включен на {fmtDate(m.joined_at)}</div>
                <div className={rl.cls}><Icon name="renew" />{rl.text}</div>
                <div className={m.skool_status === "not_invited" ? "warn" : ""}><Icon name="users" />Skool: {SKOOL_LABEL[m.skool_status] ?? m.skool_status}</div>
                <div><Icon name="src" />{m.source ?? "—"}{m.stripe_account ? <> · <b>{m.stripe_account}</b></> : null}</div>
              </div>
              {a.map((x, i) => (
                <div key={i} className={`todo ${x.urgent ? "u" : ""}`}>
                  <span>{x.text}</span>
                  <ActionButton m={m} a={x} />
                </div>
              ))}
            </div>
          );
        })}
      </div>
      <p className="count">Показани: {shown.length} от {members.length}</p>

      {demoMode && (
        <div className="demo">
          <span>Тестов режим: примерни, измислени членове с имейли @example.com.</span>
          <div className="tools">
            <form action={loadDemo}><button className="btn sm">Зареди примерни</button></form>
            <form action={clearDemo}><button className="btn sm">Изтрий примерните</button></form>
          </div>
        </div>
      )}
    </main>
  );
}
