import dns from "dns";
import path from "path";
import dotenv from "dotenv";

// Prefer DNS order as returned by the resolver (helps when db.*.supabase.co is IPv6-only).
dns.setDefaultResultOrder("verbatim");

const root = process.cwd();
dotenv.config({ path: path.join(root, ".env") });
dotenv.config({ path: path.join(root, ".env.local"), override: true });
