import { Router } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { query } from "../lib/db";
import { countUnreadHolidayOutcomes, getUnreadHolidayOutcomes } from "../lib/holidayOutcomes";
import { AuthUser } from "../types";

const router = Router();

const registerSchema = z.object({
  fullName: z.string().min(2),
  email: z.string().email(),
  password: z.string().min(8),
  role: z.enum(["manager", "employee"]).default("employee"),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
});

function signToken(user: AuthUser) {
  return jwt.sign(user, process.env.JWT_SECRET || "dev_secret", {
    expiresIn: "12h",
  });
}

router.post("/register", async (req, res, next) => {
  try {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: "Invalid payload", errors: parsed.error.flatten() });
    }

    const { fullName, email, password, role } = parsed.data;

    const existing = await query<{ id: string }>("SELECT id FROM users WHERE email = $1", [email]);
    if (existing.rowCount) {
      return res.status(409).json({ message: "Email already in use" });
    }

    const roleResult = await query<{ id: string }>("SELECT id FROM roles WHERE name = $1", [role]);
    if (!roleResult.rowCount) {
      return res.status(400).json({ message: "Invalid role" });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const inserted = await query<{ id: string; full_name: string; email: string }>(
      "INSERT INTO users (full_name, email, password_hash, role_id) VALUES ($1, $2, $3, $4) RETURNING id, full_name, email",
      [fullName, email, passwordHash, roleResult.rows[0].id],
    );

    const authUser: AuthUser = {
      ...inserted.rows[0],
      role_name: role,
      team_number: null,
      team_position: null,
      phone: null,
    };

    return res.status(201).json({
      user: authUser,
      token: signToken(authUser),
      unread_holiday_outcome_count: 0,
      unread_holiday_outcomes: [],
    });
  } catch (err) {
    return next(err);
  }
});

router.post("/login", async (req, res, next) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: "Invalid payload", errors: parsed.error.flatten() });
    }

    const { email, password } = parsed.data;

    const found = await query<{
      id: string;
      full_name: string;
      email: string;
      password_hash: string;
      role_name: string;
      team_number: string | null;
      team_position: string | null;
      phone: string | null;
    }>(
      `SELECT u.id, u.full_name, u.email, u.password_hash, r.name AS role_name,
              u.team_number, u.team_position, NULLIF(TRIM(u.phone), '') AS phone
       FROM users u
       JOIN roles r ON r.id = u.role_id
       WHERE u.email = $1`,
      [email],
    );

    if (!found.rowCount) {
      return res.status(401).json({ message: "Invalid credentials" });
    }

    const user = found.rows[0];
    const isValidPassword = await bcrypt.compare(password, user.password_hash);
    if (!isValidPassword) {
      return res.status(401).json({ message: "Invalid credentials" });
    }

    const authUser: AuthUser = {
      id: user.id,
      full_name: user.full_name,
      email: user.email,
      role_name: user.role_name as AuthUser["role_name"],
      team_number: user.team_number != null ? Number(user.team_number) : null,
      team_position: (user.team_position as AuthUser["team_position"]) || null,
      phone: user.phone,
    };

    const [unread_holiday_outcome_count, unread_holiday_outcomes] = await Promise.all([
      countUnreadHolidayOutcomes(user.id),
      getUnreadHolidayOutcomes(user.id, 8),
    ]);
    return res.json({
      user: authUser,
      token: signToken(authUser),
      unread_holiday_outcome_count,
      unread_holiday_outcomes,
    });
  } catch (err) {
    return next(err);
  }
});

export default router;
