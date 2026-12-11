import { handleStripeWebhook } from "@/lib/webhook";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Известия от Stripe на Dressed Boxes („Клуб за растеж“). Само четене: без имейли и покани. */
export async function POST(req: Request) {
  return handleStripeWebhook(req, "db", "STRIPE_DB_WEBHOOK_SECRET");
}
