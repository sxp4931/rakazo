import { ORPCError } from "@orpc/server";
import type { RouterDeps } from "../router.js";

type AdminEnv = { adminEmails?: readonly string[]; adminUserId?: string };
type AdminDeps = Pick<RouterDeps, "prisma"> & { env: AdminEnv };

/** Whether an admin who can actually review exists: the stable id must resolve to a verified
 * account; without it, a nonempty legacy email list is the fallback. */
export async function hasAvailableAdmin(deps: AdminDeps): Promise<boolean> {
  const adminUserId = deps.env.adminUserId;
  if (!adminUserId) return (deps.env.adminEmails ?? []).length > 0;
  const user = await deps.prisma.user.findUnique({
    where: { id: adminUserId },
    select: { emailVerified: true },
  });
  return Boolean(user?.emailVerified);
}

/**
 * The stable user id (RAKAZO_ADMIN_USER_ID) is authoritative when set: only that account is an
 * admin, the email list is ignored, and a missing or unverified account leaves no admin. Unset
 * falls back to the legacy verified-email list.
 */
export async function isAdmin(deps: AdminDeps, userId: string): Promise<boolean> {
  const adminUserId = deps.env.adminUserId;
  if (adminUserId) {
    if (userId !== adminUserId) return false;
    const user = await deps.prisma.user.findUnique({
      where: { id: userId },
      select: { emailVerified: true },
    });
    return Boolean(user?.emailVerified);
  }
  const admins = deps.env.adminEmails ?? [];
  if (admins.length === 0) return false;
  const user = await deps.prisma.user.findUnique({
    where: { id: userId },
    select: { email: true, emailVerified: true },
  });
  return Boolean(user?.emailVerified && admins.includes(user.email.toLowerCase()));
}

export async function requireAdmin(deps: AdminDeps, userId: string): Promise<void> {
  if (!(await isAdmin(deps, userId))) throw new ORPCError("FORBIDDEN", { message: "Admins only" });
}

/**
 * Addresses admin notices go to. The stable admin's verified address wins; otherwise the legacy
 * list. A configured id with no verified account leaves no recipients, as `isAdmin` does.
 */
export async function adminNotificationEmails(deps: AdminDeps): Promise<string[]> {
  const adminUserId = deps.env.adminUserId;
  if (!adminUserId) return [...(deps.env.adminEmails ?? [])];
  const user = await deps.prisma.user.findUnique({
    where: { id: adminUserId },
    select: { email: true, emailVerified: true },
  });
  return user?.emailVerified ? [user.email] : [];
}
