import fs from "fs";
import path from "path";
import "../src/loadEnv";
import { pool } from "../src/lib/db";

async function main() {
  const schemaPath = path.join(process.cwd(), "schema.sql");
  const sql = fs.readFileSync(schemaPath, "utf8");
  await pool.query(sql);
  console.log("schema.sql applied successfully");
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
