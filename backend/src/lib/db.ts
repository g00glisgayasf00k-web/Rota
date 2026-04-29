import "../loadEnv";
import { Pool, QueryResultRow } from "pg";

const connectionString = process.env.DATABASE_URL?.trim();

if (!connectionString) {
  console.warn(
    "[db] DATABASE_URL is missing. Create backend/.env from backend/.env.example and set the Postgres URI from Supabase (Database → Connection string → URI).",
  );
}

// Supabase (and most cloud Postgres) requires TLS from outside their network.
const useSsl =
  process.env.DATABASE_SSL === "true" ||
  /supabase\.(co|com)/i.test(connectionString || "") ||
  (connectionString?.includes("pooler.supabase") ?? false);

export const pool = new Pool({
  connectionString,
  max: 10,
  connectionTimeoutMillis: 15_000,
  ...(useSsl ? { ssl: { rejectUnauthorized: false } } : {}),
});

export async function query<T extends QueryResultRow>(text: string, params: unknown[] = []) {
  const result = await pool.query<T>(text, params);
  return result;
}
