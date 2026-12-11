import "server-only";

/* eslint-disable @typescript-eslint/no-explicit-any */

// Връзка със Systeme.io (официален Public API). Ключът е само в Netlify: SYSTEME_API_KEY.
const BASE = process.env.SYSTEME_API_BASE_FOR_TESTS ?? "https://api.systeme.io/api";
export const TVORIA_TAG = process.env.SYSTEME_TAG_NAME ?? "Творя с AI";

async function call(path: string, init: RequestInit = {}): Promise<{ status: number; data: any }> {
  const key = process.env.SYSTEME_API_KEY;
  if (!key) throw new Error("SYSTEME_API_KEY липсва.");
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { "X-API-Key": key, "Content-Type": "application/json", Accept: "application/json", ...(init.headers ?? {}) },
    cache: "no-store",
  });
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data };
}

const list = (d: any): any[] => (Array.isArray(d) ? d : Array.isArray(d?.items) ? d.items : Array.isArray(d?.data) ? d.data : []);

async function findContactByEmail(email: string): Promise<any | null> {
  const r = await call(`/contacts?email=${encodeURIComponent(email)}&limit=10`);
  if (r.status >= 400) return null;
  return list(r.data).find((c) => String(c.email ?? "").toLowerCase() === email) ?? null;
}

async function findOrCreateTag(name: string, idOverride?: string): Promise<number> {
  if (idOverride && /^\d+$/.test(idOverride)) return Number(idOverride);
  const r = await call(`/tags?limit=100&query=${encodeURIComponent(name)}`);
  const found = list(r.data).find((t) => String(t.name ?? "").trim() === name);
  if (found) return Number(found.id);
  const created = await call(`/tags`, { method: "POST", body: JSON.stringify({ name }) });
  if (created.status >= 400) throw new Error(`Systeme.io: тагът не може да се създаде (${created.status})`);
  return Number(created.data.id);
}

async function ensureContact(email: string, fullName: string | null): Promise<any> {
  const em = email.trim().toLowerCase();
  const first = (fullName ?? "").trim().split(/\s+/)[0] || undefined;
  const last = (fullName ?? "").trim().split(/\s+/).slice(1).join(" ") || undefined;
  let contact = await findContactByEmail(em);
  if (contact) return contact;
  const r = await call(`/contacts`, {
    method: "POST",
    body: JSON.stringify({ email: em, ...(first ? { fields: [{ slug: "first_name", value: first }, ...(last ? [{ slug: "surname", value: last }] : [])] } : {}) }),
  });
  if (r.status < 400) return r.data;
  contact = await findContactByEmail(em); // създаден междувременно
  if (!contact) throw new Error(`Systeme.io: контактът не може да се създаде (${r.status}): ${JSON.stringify(r.data).slice(0, 200)}`);
  return contact;
}

/** Слага таг на контакта. restart=true маха тага преди това, за да тръгне правилото/Zap-ът отново. */
async function applyTag(email: string, fullName: string | null, tagName: string, restart: boolean, tagIdOverride?: string): Promise<{ contactId: string; tagged: boolean }> {
  const contact = await ensureContact(email, fullName);
  const contactId = String(contact.id);
  const tagId = await findOrCreateTag(tagName, tagIdOverride);
  const hasTag = list(contact.tags).some((t: any) => Number(t.id) === tagId);
  if (hasTag && !restart) return { contactId, tagged: false };
  if (hasTag && restart) await call(`/contacts/${contactId}/tags/${tagId}`, { method: "DELETE" });
  const r = await call(`/contacts/${contactId}/tags`, { method: "POST", body: JSON.stringify({ tagId }) });
  if (r.status >= 400) throw new Error(`Systeme.io: тагът не може да се добави (${r.status})`);
  return { contactId, tagged: true };
}

/** Нов член: таг „Творя с AI“ → приветствен имейл (правило в Systeme.io) и покана за Skool (Zap 1). */
export function tagNewMember(email: string, fullName: string | null, restart = false) {
  return applyTag(email, fullName, TVORIA_TAG, restart, process.env.SYSTEME_TAG_ID);
}

export const ACTION_TAG = process.env.SYSTEME_ACTION_TAG_NAME ?? "Творя с AI · изисква действие";

/** Изисква действие: таг „Творя с AI · изисква действие“ → имейл до Цвета (Zap 2). Винаги наново. */
export function tagActionRequired(email: string, fullName: string | null) {
  return applyTag(email, fullName, ACTION_TAG, true, process.env.SYSTEME_ACTION_TAG_ID);
}

/** Произволен таг по име (напр. за менторската програма). Не маха и не слага наново, ако вече го има. */
export function applyTagByName(email: string, fullName: string | null, tagName: string) {
  return applyTag(email, fullName, tagName, false);
}
