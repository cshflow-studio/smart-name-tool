import { requireAdmin } from "@/lib/auth";
import { listMembers } from "@/lib/members";
import Dashboard from "@/components/Dashboard";

export const dynamic = "force-dynamic";

export default async function Home() {
  const admin = await requireAdmin();
  const members = await listMembers();
  return <Dashboard members={members} admin={admin} demoMode={process.env.DEMO_MODE === "true"} />;
}
