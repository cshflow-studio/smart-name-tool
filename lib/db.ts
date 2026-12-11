import "server-only";
import { getDatabase, type DatabaseConnection } from "@netlify/database";

let conn: DatabaseConnection | null = null;

/** Връзка с Netlify Database. В Netlify адресът идва автоматично (NETLIFY_DB_URL). */
export function db(): DatabaseConnection {
  if (!conn) conn = getDatabase();
  return conn;
}
