// Измислени членове за тестовия режим. Всички имейли са @example.com.

type DemoEvent = { type: string; text: string; actor: string; at: string };
type Demo = {
  full_name: string | null; email: string; member_type: string; status: string; plan_name: string | null;
  amount_minor: number | null; currency: string | null; billing_interval: string | null; source: string;
  access_type: string; stripe_account: string | null; stripe_customer_id: string | null; stripe_subscription_id: string | null;
  subscription_status: string | null; cancel_at_period_end: boolean; current_period_end: string | null; joined_at: string;
  last_payment_at: string | null; failed_payment_at: string | null; skool_status: string; skool_invite_sent_at: string | null;
  skool_joined_at: string | null; skool_removed_at: string | null; flag_mismatch: boolean; flag_double_billing: boolean;
  notes: string | null; events: DemoEvent[];
};

const d = (n: number) => new Date(Date.now() + n * 864e5).toISOString();

export function demoMembers(): Demo[] {
  let seq = 1;
  const make = (name: string | null, email: string, status: string, o: Partial<Demo> = {}): Demo => {
    const id = seq++;
    const stripe = o.access_type ? o.access_type === "stripe" : !["free", "lifetime"].includes(status);
    const joined = o.joined_at ?? d(-30 - id * 7);
    const base: Demo = {
      full_name: name, email, member_type: status === "free" ? "free" : status === "lifetime" ? "lifetime" : "paid", status,
      plan_name: stripe ? "Творя с AI · месечен" : status === "free" ? "Безплатен достъп" : status === "lifetime" ? "Доживотен" : null,
      amount_minor: stripe ? 2700 : null, currency: stripe ? "GBP" : null, billing_interval: stripe ? "month" : null,
      source: stripe ? "Stripe Checkout" : "Ръчно (админ)", access_type: stripe ? "stripe" : status,
      stripe_account: stripe ? "AI Cashflow" : null,
      stripe_customer_id: stripe ? `cus_demo${id}` : null, stripe_subscription_id: stripe ? `sub_demo${id}` : null,
      subscription_status: stripe ? "active" : null, cancel_at_period_end: false,
      current_period_end: stripe ? d(5 + ((id * 3) % 25)) : null, joined_at: joined,
      last_payment_at: stripe ? d(-((id * 2) % 25)) : null, failed_payment_at: null,
      skool_status: "joined", skool_invite_sent_at: joined, skool_joined_at: joined, skool_removed_at: null,
      flag_mismatch: false, flag_double_billing: false, notes: null, events: [],
    };
    const m = { ...base, ...o };
    m.events = [{ type: "purchase", text: `Включване (${m.source})`, actor: "system", at: m.joined_at }];
    if (m.skool_invite_sent_at) m.events.push({ type: "skool_invited", text: "Изпратена покана в Skool", actor: "zapier", at: m.skool_invite_sent_at });
    if (m.skool_joined_at) m.events.push({ type: "skool_joined", text: "Влязъл в Skool", actor: "system", at: m.skool_joined_at });
    if (m.last_payment_at) m.events.push({ type: "payment_succeeded", text: "Успешно плащане", actor: "stripe", at: m.last_payment_at });
    if (m.failed_payment_at) m.events.push({ type: "payment_failed", text: "Неуспешно плащане", actor: "stripe", at: m.failed_payment_at });
    if (m.status === "cancelling") m.events.push({ type: "cancel_requested", text: "Заявено прекратяване в края на периода", actor: "stripe", at: d(-3) });
    if (m.status === "removal_required") m.events.push({ type: "period_ended", text: "Край на платения период", actor: "stripe", at: m.current_period_end ?? d(-1) });
    if (m.skool_removed_at) m.events.push({ type: "skool_removed", text: "Премахнат от Skool (ръчно)", actor: "admin", at: m.skool_removed_at });
    return m;
  };
  const club = { plan_name: "Клуб за растеж (стар)", amount_minor: 3700, source: "Stripe · Клуб за растеж", stripe_account: "Dressed Boxes" };

  return [
    make("Мария Петрова", "maria.petrova@example.com", "active", { notes: "Пита за Etsy модула" }),
    make("Елена Георгиева", "elena.g@example.com", "active", { plan_name: "Творя с AI · годишен", amount_minor: 27000, billing_interval: "year" }),
    make("Десислава Иванова", "desi.iv@example.com", "active", { currency: "EUR", amount_minor: 3200 }),
    make("Ралица Колева", "ralica.k@example.com", "invite_pending", { joined_at: d(0), last_payment_at: d(0), skool_status: "not_invited", skool_invite_sent_at: null, skool_joined_at: null }),
    make("Теодора Маринова", "teodora.m@example.com", "invite_pending", { joined_at: d(-5), last_payment_at: d(-5), skool_status: "invited", skool_invite_sent_at: d(-5), skool_joined_at: null }),
    make("Виктория Тодорова", "viki.t@example.com", "cancelling", { cancel_at_period_end: true, current_period_end: d(4) }),
    make("Петя Христова", "petya.h@example.com", "cancelling", { cancel_at_period_end: true, current_period_end: d(40) }),
    make("Яна Николова", "yana.n@example.com", "payment_problem", { subscription_status: "past_due", failed_payment_at: d(-2), current_period_end: d(-2) }),
    make("Ивелина Попова", "iva.p@example.com", "removal_required", { subscription_status: "canceled", cancel_at_period_end: true, current_period_end: d(-1) }),
    make("Даниела Кирова", "dani.k@example.com", "churned", { subscription_status: "canceled", current_period_end: d(-40), skool_status: "removed", skool_removed_at: d(-39) }),
    make("Милена Пенева", "milena.p@example.com", "free", { notes: "Гост лектор" }),
    make("Светла Стефанова", "svetla.s@example.com", "lifetime", { notes: "Основателски пакет" }),
    make("Невена Генчева", "nevena.g@example.com", "active", { access_type: "skool_billing", source: "Skool (стар абонамент)", plan_name: "Skool абонамент", amount_minor: 2900, currency: "USD", stripe_account: null, stripe_customer_id: null, stripe_subscription_id: null, subscription_status: null, current_period_end: null, last_payment_at: null }),
    make("Христина Янкова", "hristina.y@example.com", "active", { flag_mismatch: true }),
    make(null, "no-name-buyer@example.com", "active", { stripe_subscription_id: null }),
    make("Здравка Петкова", "zdravka.p@example.com", "active", { ...club, joined_at: d(-400), notes: "Стар член на Клуб за растеж" }),
    make("Веселина Тошева", "veselina.t@example.com", "cancelling", { ...club, cancel_at_period_end: true, current_period_end: d(9) }),
    make("Мирослава Начева", "mira.n@example.com", "payment_problem", { ...club, subscription_status: "past_due", failed_payment_at: d(-1), current_period_end: d(-1) }),
  ];
}
