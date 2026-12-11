import Link from "next/link";
import { requireAdmin } from "@/lib/auth";
import { listMembers } from "@/lib/members";
import ImportForm from "@/components/ImportForm";
import Wave from "@/components/Wave";
import ClubImport from "@/components/ClubImport";
import PrepaidImport from "@/components/PrepaidImport";
import { accountConfigured } from "@/lib/stripe-sync";

export const dynamic = "force-dynamic";

export default async function ImportPage() {
  await requireAdmin();
  const existing = (await listMembers()).map((m) => m.email.toLowerCase());
  return (
    <main className="wrap">
      <p><Link href="/" className="btn sm">← Всички членове</Link></p>
      <h1>Импорт<small>Клуб за растеж и Skool CSV</small></h1>
      <Wave />
      <ClubImport configured={accountConfigured("db")} />
      <PrepaidImport />
      <ImportForm existing={existing} />
    </main>
  );
}
