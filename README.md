# DB Cargo Rota App

Production-ready starter for a staff scheduling application with:
- `frontend`: Next.js + Tailwind CSS (mobile-first UI)
- `backend`: Express + PostgreSQL + JWT auth + RBAC

## Features Implemented

- Secure register/login with bcrypt password hashing
- Role-based access control (`admin`, `manager`, `employee`)
- REST API route separation:
  - `/auth`
  - `/users`
  - `/shifts`
- Shift clash detection on create
- Drag-and-drop shift date editing (manager/admin)
- Weekly/monthly calendar density toggle
- Employee-focused upcoming shifts dashboard
- Admin/manager employee list view
- Backend structure ready for notification workers (Phase 2)

## Project Structure

```text
DB Cargo Rota App/
  backend/
    src/
      index.ts
      types.ts
      lib/db.ts
      middleware/auth.ts
      routes/auth.ts
      routes/users.ts
      routes/shifts.ts
    schema.sql
    .env.example
  frontend/
    src/app/layout.tsx
    src/app/page.tsx
    .env.example
```

## Setup

### 1) Database

1. Create a PostgreSQL database (example: `rota_app`)
2. Run the schema:
   - `psql -U postgres -d rota_app -f backend/schema.sql`

### 2) Backend

1. Copy env file: `backend/.env.example` -> `backend/.env`
2. Update values (especially `DATABASE_URL` and `JWT_SECRET`)
3. Run:
   - `cd backend`
   - `npm install`
   - `npm run dev`

Backend runs on `http://localhost:4000`.

### 3) Frontend

1. Copy env file: `frontend/.env.example` -> `frontend/.env.local`
2. Run:
   - `cd frontend`
   - `npm install`
   - `npm run dev`

Frontend runs on `http://localhost:3000`.

---

## Deploying on Railway (full guide)

This app is a split stack:
- `frontend/` = Next.js web app
- `backend/` = Express API
- PostgreSQL database

Railway fits this architecture well because the API is a long-running Node service and may run scheduled jobs.

### Recommended production layout

- Railway service 1: **PostgreSQL**
- Railway service 2: **backend** (`backend/`)
- Railway service 3: **frontend** (`frontend/`)

You can host all 3 in one Railway project.

### 0) Prerequisites

1. Push this repository to GitHub/GitLab/Bitbucket.
2. Create a Railway account and a new project.
3. Keep this repo structure as-is (`frontend` and `backend` folders).

### 1) Create PostgreSQL on Railway

1. In Railway project: **New → Database → PostgreSQL**.
2. Wait for it to provision.
3. Open the PostgreSQL service and copy its connection variable (usually exposed as `DATABASE_URL`).

### 2) Apply database schema

Run schema once against Railway Postgres:

```bash
psql "YOUR_RAILWAY_DATABASE_URL" -f backend/schema.sql
```

If you do not have `psql`, use any SQL client and run `backend/schema.sql` manually.

### 3) Deploy backend service on Railway

1. In Railway: **New → GitHub Repo** (or your Git provider), select this repo.
2. Configure this service to build from the `backend` folder:
   - Root directory: `backend`
   - Build command: `npm install && npm run build`
   - Start command: `npm start`

3. Add backend environment variables (Railway service → Variables):

```env
NODE_ENV=production
PORT=4000
DATABASE_URL=${{Postgres.DATABASE_URL}}   # or paste the actual URL
JWT_SECRET=replace_with_a_long_random_secret
FRONTEND_URL=https://YOUR_FRONTEND_DOMAIN
```

Notes:
- `FRONTEND_URL` must match the frontend URL exactly (scheme + host).
- Do not expose `DATABASE_URL` or `JWT_SECRET` to the frontend.
- Add optional SMTP/overtime vars from `backend/.env.example` if you need email digest features.

4. Deploy backend and verify:
   - `GET https://YOUR_BACKEND_DOMAIN/health`
   - `GET https://YOUR_BACKEND_DOMAIN/health/db`

### 4) Deploy frontend service on Railway

1. Add another service from the same repo.
2. Configure for `frontend`:
   - Root directory: `frontend`
   - Build command: `npm install && npm run build`
   - Start command: `npm start`

3. Add frontend env variables:

```env
NODE_ENV=production
NEXT_PUBLIC_API_URL=https://YOUR_BACKEND_DOMAIN
```

No trailing slash on `NEXT_PUBLIC_API_URL`.

4. Deploy frontend and open the generated Railway domain.

### 5) Final CORS alignment

After frontend is live, set backend `FRONTEND_URL` to that exact frontend URL and redeploy backend.

If you later add a custom domain, update `FRONTEND_URL` again to the custom domain and redeploy backend.

### 6) Custom domains (optional)

You can assign custom domains separately:
- Frontend: `app.yourdomain.com`
- Backend: `api.yourdomain.com`

Then set:

```env
# backend
FRONTEND_URL=https://app.yourdomain.com

# frontend
NEXT_PUBLIC_API_URL=https://api.yourdomain.com
```

### 7) Runtime behavior and scheduler note

The overtime digest scheduler runs inside the backend Node process. For reliable scheduled execution:
- use an always-on backend plan/environment, and
- avoid environments that sleep aggressively when idle.

### 8) Quick smoke test checklist

1. Register/login works from frontend UI.
2. Create/edit/delete shift works.
3. `GET /health` and `GET /health/db` are healthy.
4. No CORS errors in browser console.
5. Frontend requests go to your Railway backend domain (check Network tab).

### 9) Common issues

- **CORS blocked**
  - Backend `FRONTEND_URL` is wrong or missing.
  - Fix value and redeploy backend.

- **Frontend calls localhost in production**
  - `NEXT_PUBLIC_API_URL` not set in Railway frontend service.
  - Set it, redeploy frontend.

- **DB connection fails**
  - Backend `DATABASE_URL` is incorrect or not linked.
  - Confirm the variable points to Railway Postgres and redeploy.

- **JWT login fails after redeploy**
  - `JWT_SECRET` changed unexpectedly.
  - Keep a stable secret across backend redeploys.

- **Scheduler not firing**
  - Backend instance sleeping or restarted frequently.
  - Use a plan/setting that keeps backend alive.

## API Snapshot

### Auth
- `POST /auth/register`
- `POST /auth/login`

### Users
- `GET /users` (admin/manager)
- `PATCH /users/:id/role` (admin)
- `DELETE /users/:id` (admin)

### Shifts
- `GET /shifts` (role-aware response)
- `POST /shifts` (admin/manager)
- `PUT /shifts/:id` (admin/manager)
- `DELETE /shifts/:id` (admin/manager)

## Next Steps (Bonus Roadmap)

- Add PDF export endpoint (weekly/monthly rota)
- Add analytics endpoint (hours worked per employee)
- Add notification job queue for email/push integrations
- Add PWA manifest/service worker for installable mobile app
