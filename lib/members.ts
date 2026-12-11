import "server-only";
import { db } from "./db";
import type { Member } from "./status";

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v == null ? null : String(v));

function toMember(r: Record<string, unknown>): Member {
  const out: Record<string, unknown> = { ...r };
  for (const k of Object.keys(out)) if (out[k] instanceof Date) out[k] = iso(out[k]);
  out.id = Number(r.id);
  delete out.created_at;
  return out as unknown as Member;
}

export async function listMembers(): Promise<Member[]> {
  const rows = await db().sql<Record<string, unknown>>`SELECT * FROM members ORDER BY joined_at DESC NULLS LAST, id DESC`;
  return rows.map(toMember);
}

export async function getMember(id: number): Promise<Member | null> {
  const rows = await db().sql<Record<string, unknown>>`SELECT * FROM members WHERE id = ${id}`;
  return rows[0] ? toMember(rows[0]) : null;
}

export type MemberEvent = { id: number; event_type: string; description: string; actor: string; created_at: string };

export async function getEvents(id: number): Promise<MemberEvent[]> {
  const rows = await db().sql<Record<string, unknown>>`
    SELECT id, event_type, description, actor, created_at FROM member_events WHERE member_id = ${id} ORDER BY created_at DESC, id DESC`;
  return rows.map((r) => ({ ...r, id: Number(r.id), created_at: iso(r.created_at) }) as MemberEvent);
}
