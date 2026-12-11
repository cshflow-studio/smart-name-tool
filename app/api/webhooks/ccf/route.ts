import { NextResponse } from "next/server";
import { aicfStripe } from "@/lib/stripe-sync";
import { db } from "@/lib/db";
import { upsertFromCheckout, markTagged, recordInvoice } from "@/lib/ccf";
import { applyTagByName } from "@/lib/systeme";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Менторска програма Creative Cash Flow: отделен webhook, не пипа членовете на „Творя с AI“. */
export async function POST(req: Request) {
  const secret = process.env.STRIPE_CCF_WEBHOOK_SECRET;
  const signature = req.headers.get("stripe-signature");
  if (!secret || !signature) return NextResponse.json({ error: "missing signature" }, { status: 400 });
  const body = await req.text();
  let event;
  try {
    event = aicfStripe().webhooks.constructEvent(body, signature, secret);
  } catch {
    return NextResponse.json({ error: "invalid signature" }, { status: 400 });
  }

  const sql = db().sql;
  const fresh = await sql`INSERT INTO processed_events (event_id, source, event_type)
                          VALUES (${event.id}, ${"stripe:ccf"}, ${event.type})
                          ON CONFLICT (event_id) DO NOTHING RETURNING event_id`;
  if (!fresh.length) return NextResponse.json({ received: true, duplicate: true });

  try {
    const o = event.data.object as unknown as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    if (event.type === "checkout.session.completed") {
      // Курс „От книга към видео“: само таг в Systeme.io. Без менторство, без членове, без Skool.
      const plink = typeof o.payment_link === "string" ? o.payment_link : o.payment_link?.id;
      const bookLinks = (process.env.BOOK_VIDEO_PLINKS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
      if (plink && bookLinks.includes(plink)) {
        const tagName = process.env.SYSTEME_BOOK_VIDEO_TAG_NAME;
        const email = String(o.customer_details?.email ?? o.customer_email ?? "").trim().toLowerCase();
        if (!tagName || !process.env.SYSTEME_API_KEY || !email) {
          return NextResponse.json({ received: true, ignored: "книга към видео: липсва таг, ключ или имейл" });
        }
        const name = o.customer_details?.individual_name || o.customer_details?.name || null;
        await applyTagByName(email, name, tagName); // при грешка → 500 и Stripe опитва пак
        console.log("book-video tagged", event.id, email);
        return NextResponse.json({ received: true, bookVideo: 1 });
      }

      const r = await upsertFromCheckout(o);
      if (!r) return NextResponse.json({ received: true, ignored: "не е менторството" });
      const tag = process.env.SYSTEME_CCF_TAG_NAME;
      if (tag && process.env.SYSTEME_API_KEY) {
        const email = String(o.customer_details?.email ?? "").toLowerCase();
        const name = o.customer_details?.individual_name ?? o.customer_details?.name ?? null;
        try {
          await applyTagByName(email, name, tag);
          await markTagged(r.id);
        } catch (err) {
          await markTagged(r.id, (err as Error).message);
          throw err; // Stripe ще опита пак; тагът не се дублира.
        }
      }
      return NextResponse.json({ received: true, student: r.id });
    }
    if (event.type === "invoice.paid" || event.type === "invoice.payment_failed") {
      const hit = await recordInvoice(o, event.type === "invoice.payment_failed");
      return NextResponse.json({ received: true, matched: hit });
    }
    return NextResponse.json({ received: true, ignored: event.type });
  } catch (err) {
    await sql`DELETE FROM processed_events WHERE event_id = ${event.id}`;
    console.error("ccf webhook error", event.id, err);
    return NextResponse.json({ error: "processing failed" }, { status: 500 });
  }
}
