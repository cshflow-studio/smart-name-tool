import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

/**
 * Постоянни адреси за бутоните на менторската програма.
 * До CCF_PROMO_UNTIL водят към промо линковете, след това към линковете с пълна цена.
 * /go/ccf-1 = една вноска, /go/ccf-2 = две вноски.
 */
export async function GET(req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const n = slug === "ccf-1" ? "1" : slug === "ccf-2" ? "2" : null;
  if (!n) return NextResponse.redirect("https://www.podbg.com", 302);
  const until = Date.parse(process.env.CCF_PROMO_UNTIL ?? "");
  const promo = Number.isFinite(until) && Date.now() < until;
  const target = process.env[`CCF_LINK_${promo ? "PROMO" : "FULL"}_${n}`] ?? process.env[`CCF_LINK_FULL_${n}`];
  if (!target) return NextResponse.redirect("https://www.podbg.com", 302);
  const url = new URL(target);
  new URL(req.url).searchParams.forEach((v, k) => url.searchParams.set(k, v));
  const res = NextResponse.redirect(url.toString(), 302);
  res.headers.set("Cache-Control", "no-store");
  return res;
}
