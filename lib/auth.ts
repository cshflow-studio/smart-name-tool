import "server-only";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SESSION_COOKIE, verifySession, allowedAdmins } from "./session";

/** Връща имейла на влезлия администратор или пренасочва към входа. */
export async function requireAdmin(): Promise<string> {
  const store = await cookies();
  const email = await verifySession(store.get(SESSION_COOKIE)?.value);
  if (!email || !allowedAdmins().includes(email)) redirect("/login");
  return email;
}
