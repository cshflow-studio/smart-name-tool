import { handleStripeWebhook } from "@/lib/webhook";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Известия от Stripe на AI Cashflow („Творя с AI“). */
export async function POST(req: Request) {
  return handleStripeWebhook(req, "aicf", "STRIPE_AICF_WEBHOOK_SECRET");
}
