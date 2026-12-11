// Статуси, етикети и правилата „Изисква действие“. Ползват се и в браузъра, и на сървъра.

export type Status =
  | "active" | "invite_pending" | "cancelling" | "payment_problem"
  | "removal_required" | "churned" | "free" | "lifetime";

export const STATUS: Record<Status, { label: string; bg: string; fg: string }> = {
  active: { label: "Активен", bg: "#93A876", fg: "#fff" },
  invite_pending: { label: "Чака покана", bg: "#F5C462", fg: "#3E2B36" },
  cancelling: { label: "Прекратява се", bg: "#E8913C", fg: "#fff" },
  payment_problem: { label: "Проблем с плащането", bg: "#E4707F", fg: "#fff" },
  removal_required: { label: "За премахване", bg: "#B81A4B", fg: "#fff" },
  churned: { label: "Напуснал", bg: "#3E2B36", fg: "#fff" },
  free: { label: "Безплатен", bg: "#8A9463", fg: "#fff" },
  lifetime: { label: "Доживотен", bg: "#F2A98F", fg: "#3E2B36" },
};
export const STATUS_KEYS = Object.keys(STATUS) as Status[];

export const ACCESS_TYPES: Record<string, string> = {
  stripe: "Плаща през Stripe",
  skool_billing: "Плаща през Skool",
  free: "Безплатен член",
  lifetime: "Доживотен достъп",
  prepaid: "Платил еднократно (1 година)",
  other: "Друг тип достъп",
};

export const SKOOL_LABEL: Record<string, string> = {
  not_invited: "Не е поканен",
  invited: "Поканен, не е влязъл",
  joined: "Влязъл",
  removed: "Премахнат",
};

/** Член във вида, в който стига до браузъра (датите са ISO низове). */
export type Member = {
  id: number;
  full_name: string | null;
  email: string;
  phone: string | null;
  member_type: string;
  status: Status;
  plan_name: string | null;
  amount_minor: number | null;
  currency: string | null;
  billing_interval: string | null;
  source: string | null;
  access_type: string | null;
  stripe_account: string | null;
  systeme_contact_id: string | null;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  subscription_status: string | null;
  cancel_at_period_end: boolean;
  current_period_end: string | null;
  joined_at: string | null;
  last_payment_at: string | null;
  failed_payment_at: string | null;
  skool_status: string;
  skool_invite_sent_at: string | null;
  skool_joined_at: string | null;
  skool_removed_at: string | null;
  flag_mismatch: boolean;
  flag_double_billing: boolean;
  notes: string | null;
  is_demo: boolean;
  updated_at: string | null;
  discount_minor?: number | null;
  discount_until?: string | null;
  discount_label?: string | null;
};

export type ActionItem = { text: string; urgent: boolean; button?: "invite" | "joined" | "removed" | "resolve" };

const DAY = 864e5;
export function daysFromNow(iso: string | null, now = Date.now()): number {
  if (!iso) return 0;
  return Math.round((new Date(iso).getTime() - now) / DAY);
}

export function fmtDate(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString("bg-BG", { day: "numeric", month: "short", year: "numeric" });
}

export function actionsFor(m: Member, now = Date.now()): ActionItem[] {
  const a: ActionItem[] = [];
  if (m.status === "invite_pending" && m.skool_status === "not_invited")
    a.push({ text: "Платил, но не е поканен в Skool", urgent: true, button: "invite" });
  if (m.status === "invite_pending" && m.skool_status === "invited" && m.skool_invite_sent_at && daysFromNow(m.skool_invite_sent_at, now) <= -3)
    a.push({ text: `Поканен преди ${-daysFromNow(m.skool_invite_sent_at, now)} дни, не е приел поканата`, urgent: false, button: "joined" });
  if (m.status === "payment_problem")
    a.push({ text: `Неуспешно плащане на ${fmtDate(m.failed_payment_at)}`, urgent: true });
  if (m.status === "cancelling" && m.current_period_end && daysFromNow(m.current_period_end, now) <= 7)
    a.push({ text: `Достъпът приключва след ${Math.max(0, daysFromNow(m.current_period_end, now))} дни`, urgent: false });
  if (m.access_type === "prepaid" && ["active", "cancelling"].includes(m.status) && m.current_period_end && daysFromNow(m.current_period_end, now) <= 14)
    a.push({ text: `Еднократният достъп изтича след ${Math.max(0, daysFromNow(m.current_period_end, now))} дни`, urgent: false });
  if (m.subscription_status === "trialing" && !m.cancel_at_period_end && m.current_period_end && daysFromNow(m.current_period_end, now) <= 1)
    a.push({ text: `Пробният период свършва след ${Math.max(0, daysFromNow(m.current_period_end, now))} дни. После първо плащане.`, urgent: false });
  if (m.status === "removal_required")
    a.push({ text: "Премахнете достъпа от Skool", urgent: true, button: "removed" });
  if (m.flag_mismatch)
    a.push({ text: "Разминаване между Stripe и записания статус", urgent: true, button: "resolve" });
  if (m.flag_double_billing)
    a.push({ text: "Риск от двойно плащане: активен на две места", urgent: true, button: "resolve" });
  const missing: string[] = [];
  if (!m.full_name) missing.push("име");
  if (m.access_type === "stripe" && !m.stripe_subscription_id) missing.push("Stripe абонамент");
  if (missing.length) a.push({ text: `Липсваща информация: ${missing.join(", ")}`, urgent: false });
  return a;
}

/** Отстъпка, която важи в момента (напр. първият месец с BLACK50). */
export function activeDiscount(m: Member): boolean {
  return m.discount_minor != null && !!m.discount_until && new Date(m.discount_until).getTime() > Date.now();
}

/** Сумата, която членът плаща в момента: с отстъпката, ако важи, иначе цената на плана. */
export function currentAmount(m: Member): number | null {
  return activeDiscount(m) ? Number(m.discount_minor) : m.amount_minor;
}

export function priceText(m: Member): string {
  if (m.status === "free" || m.member_type === "free") return "Безплатен достъп";
  if (m.status === "lifetime" || m.member_type === "lifetime") return "Доживотен достъп";
  if (m.access_type === "prepaid") return "Еднократно · 1 година";
  if (!m.amount_minor) return "—";
  const sym: Record<string, string> = { GBP: "£", EUR: "€", USD: "$" };
  const amount = (m.amount_minor / 100).toLocaleString("bg-BG", { maximumFractionDigits: 2 });
  const per = m.billing_interval === "year" ? "година" : "месец";
  const fmt = (minor: number) => `${sym[m.currency ?? ""] ?? ""}${(minor / 100).toLocaleString("bg-BG", { maximumFractionDigits: 2 })}${sym[m.currency ?? ""] ? "" : " " + (m.currency ?? "")}`;
  if (activeDiscount(m)) {
    const until = new Date(m.discount_until as string).toLocaleDateString("bg-BG", { day: "numeric", month: "numeric" });
    return `${fmt(Number(m.discount_minor))} (${m.discount_label ?? "отстъпка"}) до ${until}, после ${fmt(m.amount_minor)}/${per}`;
  }
  return `${sym[m.currency ?? ""] ?? ""}${amount}${sym[m.currency ?? ""] ? "" : " " + (m.currency ?? "")}/${per}`;
}

export function nextPayment(m: Member): string | null {
  if (["active", "payment_problem", "invite_pending"].includes(m.status) && m.stripe_subscription_id && !m.cancel_at_period_end)
    return m.current_period_end;
  return null;
}

export function accessEnd(m: Member): string | null {
  if (m.access_type === "prepaid") return m.current_period_end;
  return ["cancelling", "removal_required", "churned"].includes(m.status) ? m.current_period_end : null;
}
