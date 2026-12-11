import "server-only";
import { NextResponse } from "next/server";
import { stripeFor, syncSubscription, subscriptionIdFromEvent, hintFromEvent, type AccountKey } from "@/lib/stripe-sync";
import { db } from "@/lib/db";

/** Общ приемник за известията от Stripe. Подписът се проверява задължително. */
export async function handleStripeWebhook(req: Request, acc: AccountKey, secretEnv: string) {
  const secret = process.env[secretEnv];
  const signature = req.headers.get("stripe-signature");
  if (!secret || !signature) return NextResponse.json({ error: "missing signature" }, { status: 400 });

  const body = await req.text();
  let event;
  try {
    event = stripeFor(acc).webhooks.constructEvent(body, signature, secret);
  } catch {
    return NextResponse.json({ error: "invalid signature" }, { status: 400 });
  }

  const sql = db().sql;
  // Защита от повторно обработване на едно и също събитие.
  const fresh = await sql`INSERT INTO processed_events (event_id, source, event_type)
                          VALUES (${event.id}, ${"stripe:" + acc}, ${event.type})
                          ON CONFLICT (event_id) DO NOTHING RETURNING event_id`;
  if (!fresh.length) return NextResponse.json({ received: true, duplicate: true });

  const subscriptionId = subscriptionIdFromEvent(event);
  if (!subscriptionId) return NextResponse.json({ received: true, ignored: event.type });

  try {
    const result = await syncSubscription(subscriptionId, hintFromEvent(event), acc);
    return NextResponse.json({ received: true, ...result });
  } catch (err) {
    // Махаме записа, за да може Stripe да опита отново.
    await sql`DELETE FROM processed_events WHERE event_id = ${event.id}`;
    console.error(`stripe webhook error (${acc})`, event.id, err);
    return NextResponse.json({ error: "processing failed" }, { status: 500 });
  }
}
