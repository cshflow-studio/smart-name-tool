import { NextResponse } from "next/server";
import { createHash, timingSafeEqual } from "node:crypto";
import { workshopApply, workshopAuto, workshopConfigured, workshopPlan } from "@/lib/workshop";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function authorized(req: Request): boolean {
  const expected = process.env.CRON_SECRET;
  const got = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!expected || !got) return false;
  const a = createHash("sha256").update(expected).digest();
  const b = createHash("sha256").update(got).digest();
  return timingSafeEqual(a, b);
}

/** Часова проверка: сверява AI Работилница с таблото. Променя само при WORKSHOP_SYNC=true. */
export async function POST(req: Request) {
  if (!authorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!workshopConfigured()) return NextResponse.json({ skipped: "няма WORKSHOP_ADMIN_KEY" });
  try {
    if (!workshopAuto()) {
      const plan = await workshopPlan();
      return NextResponse.json({ auto: false, planned: plan.length });
    }
    return NextResponse.json({ auto: true, ...(await workshopApply(18000)) });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message.slice(0, 200) }, { status: 502 });
  }
}
