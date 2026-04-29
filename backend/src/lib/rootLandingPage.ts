/** JSON discovery document (for scripts / curl ?format=json). */
export function rootApiInfo() {
  return {
    name: "DB Cargo Rota API",
    note: "This server speaks JSON. The web UI is the Next.js app (see links on the HTML home page).",
    routes: {
      "GET /": "This page — HTML in browsers, or add ?format=json for JSON",
      "GET /health": "API process is up",
      "GET /health/db": "PostgreSQL connectivity check",
      "POST /auth/register": "Create account (JSON body)",
      "POST /auth/login": "Login (JSON body)",
      "GET /users": "List users (JWT, admin/manager)",
      "GET /shifts": "List shifts (JWT)",
    },
  };
}

function escapeHtml(s: string) {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Simple HTML so opening http://localhost:4000/ in a browser is not raw JSON / “pretty print”. */
export function rootLandingHtml(frontendUrl: string): string {
  const app = escapeHtml(frontendUrl);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>DB Cargo Rota API</title>
  <style>
    :root { color-scheme: dark; }
    body { font-family: system-ui, sans-serif; margin: 0; min-height: 100vh; background: #0f172a; color: #e2e8f0; }
    main { max-width: 40rem; margin: 0 auto; padding: 2rem 1.25rem; }
    h1 { font-size: 1.5rem; margin: 0 0 0.5rem; }
    p { line-height: 1.55; color: #94a3b8; margin: 0.75rem 0; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 0.75rem; padding: 1.25rem; margin-top: 1.25rem; }
    a { color: #38bdf8; text-decoration: none; }
    a:hover { text-decoration: underline; }
    ul { margin: 0.5rem 0 0; padding-left: 1.25rem; color: #cbd5e1; }
    code { background: #334155; padding: 0.15rem 0.4rem; border-radius: 0.25rem; font-size: 0.9em; }
  </style>
</head>
<body>
  <main>
    <h1>DB Cargo Rota API</h1>
    <p>This address is the <strong>JSON API</strong>, not the staff scheduling UI. Use the web app to log in and manage rotas.</p>
    <p><a href="${app}">Open web app → ${app}</a></p>
    <div class="card">
      <p style="margin:0 0 0.5rem"><strong>Quick checks</strong></p>
      <ul>
        <li><a href="/health"><code>/health</code></a> — process OK</li>
        <li><a href="/health/db"><code>/health/db</code></a> — database OK</li>
        <li>Machine-readable route list: <a href="/?format=json"><code>/?format=json</code></a></li>
      </ul>
    </div>
  </main>
</body>
</html>`;
}
