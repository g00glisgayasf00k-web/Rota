export type RoleName = "admin" | "manager" | "employee";

export type TeamPosition = "supervisor" | "operator" | "member_1" | "member_2";

export type AuthUser = {
  id: string;
  email: string;
  full_name: string;
  role_name: RoleName;
  team_number: number | null;
  team_position: TeamPosition | null;
  phone: string | null;
};
