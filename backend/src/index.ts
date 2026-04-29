import express from "express";
import cors from "cors";
import { pool } from "./lib/db";
import {
  ensureOvertimeReportConfigTable,
  ensureShiftOvertimeApprovalColumn,
} from "./lib/ensureOvertimeReportConfigTable";
import { rootApiInfo, rootLandingHtml } from "./lib/rootLandingPage";
import authRoutes from "./routes/auth";
import userRoutes from "./routes/users";
import shiftRoutes from "./routes/shifts";
import overtimeRoutes from "./routes/overtime";
import { startOvertimeDigestScheduler } from "./overtimeDigestCron";

const app = express();
const port = Number(process.env.PORT) || 4000;

app.use(
  cors({
    origin: process.env.FRONTEND_URL || "http://localhost:3000",
    credentials: true,
  }),
);
app.use(express.json());

function wantsJsonRoot(req: express.Request) {
  if (req.query.format === "json") return true;
  const accept = req.get("accept") || "";
  // curl / Postman often send application/json only
  if (accept.includes("application/json") && !accept.includes("text/html")) return true;
  return false;
}

app.get("/", (req, res) => {
  const frontend = process.env.FRONTEND_URL || "http://localhost:3000";
  if (wantsJsonRoot(req)) {
    return res.json(rootApiInfo());
  }
  res.type("html").send(rootLandingHtml(frontend));
});

app.get("/health", (_req, res) => res.json({ status: "ok" }));

app.get("/health/db", async (_req, res) => {
  const dbUrl = process.env.DATABASE_URL?.trim();
  if (!dbUrl) {
    return res.status(503).json({
      status: "error",
      database: "disconnected",
      code: "MISSING_DATABASE_URL",
      message:
        "DATABASE_URL is not set in backend/.env. Copy backend/.env.example to backend/.env, then add the Postgres URI from Supabase → Project Settings → Database → Connection string → URI. Note: NEXT_PUBLIC_SUPABASE_URL is for the frontend only and cannot replace DATABASE_URL.",
    });
  }
  try {
    await pool.query("SELECT 1");
    return res.json({ status: "ok", database: "connected" });
  } catch (err) {
    const code = err instanceof Error && "code" in err ? String((err as NodeJS.ErrnoException).code) : "unknown";
    return res.status(503).json({
      status: "error",
      database: "disconnected",
      code,
      message:
        "Cannot reach PostgreSQL. Check DATABASE_URL in backend/.env (password, host, port). Run backend/schema.sql in Supabase SQL Editor, then restart the API.",
    });
  }
});

app.use("/auth", authRoutes);
app.use("/users", userRoutes);
app.use("/shifts", shiftRoutes);
app.use("/overtime", overtimeRoutes);

app.use((_req, res) => {
  res.status(404).json({
    message: "Not found",
    hint: "Open GET / (browser) for the API landing page, or GET /?format=json. Auth: POST /auth/login and /auth/register (not /api/auth).",
  });
});

app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(err);
  const errno = err as NodeJS.ErrnoException;
  if (errno.code === "ECONNREFUSED" || errno.code === "ENOTFOUND") {
    return res.status(503).json({
      message:
        "Database unreachable. In backend/.env set DATABASE_URL to the Postgres URI from Supabase → Project Settings → Database → Connection string → URI (not NEXT_PUBLIC_SUPABASE_URL). Apply backend/schema.sql in the SQL Editor, then restart the API.",
    });
  }
  const message = err instanceof Error ? err.message : "Server error";
  return res.status(500).json({ message });
});

void (async () => {
  try {
    await ensureOvertimeReportConfigTable();
    await ensureShiftOvertimeApprovalColumn();
  } catch (e) {
    console.error(
      "[startup] Could not run DB migrations (overtime_report_config / shifts.overtime_approved_for_report). Apply backend/schema.sql in Postgres, or fix DATABASE_URL.",
      e,
    );
  }
  app.listen(port, () => {
    console.log(`API running on http://localhost:${port}`);
    startOvertimeDigestScheduler();
  });
})();
