import { ORPCError } from "@orpc/server";
import { modelCreditCapStatus, runAsSystem, setModelCreditCap } from "@rakazo/db";
import { requireAdmin } from "../auth/admins.js";
import type { RouterContext } from "./context.js";

type Account = { id: string; name: string; email: string };
type CapStatus = Awaited<ReturnType<typeof modelCreditCapStatus>>;

function toStatus(account: Account, status: CapStatus) {
  return {
    account,
    capMicros: status.capMicros === null ? null : Number(status.capMicros),
    committedMicros: Number(status.committedMicros),
    remainingMicros: status.remainingMicros === null ? null : Number(status.remainingMicros),
  };
}

/** Matches the operator command: exactly one account may match, ignoring case. */
async function findAccount(
  prisma: RouterContext["deps"]["prisma"],
  email: string,
): Promise<Account> {
  const normalized = email.trim().toLowerCase();
  const matches = await prisma.user.findMany({
    where: { email: { equals: normalized, mode: "insensitive" } },
    select: { id: true, name: true, email: true },
    take: 2,
  });
  if (matches.length !== 1)
    throw new ORPCError("NOT_FOUND", { message: "No single account has that email" });
  return matches[0]!;
}

export function modelCreditCapRoutes({ deps, authed }: RouterContext) {
  const manage = <T>(fn: () => Promise<T>) =>
    runAsSystem("manage an account's model credit cap", fn);

  return {
    modelCreditCap: {
      status: authed.modelCreditCap.status.handler(async ({ context, input }) => {
        await requireAdmin(deps, context.actor.userId);
        return manage(async () => {
          const account = await findAccount(deps.prisma, input.email);
          return toStatus(account, await modelCreditCapStatus(deps.prisma, account.id));
        });
      }),
      set: authed.modelCreditCap.set.handler(async ({ context, input }) => {
        await requireAdmin(deps, context.actor.userId);
        return manage(async () => {
          const account = await findAccount(deps.prisma, input.email);
          return toStatus(
            account,
            await setModelCreditCap(
              deps.prisma,
              account.id,
              BigInt(input.capMicros),
              context.actor.userId,
            ),
          );
        });
      }),
      clear: authed.modelCreditCap.clear.handler(async ({ context, input }) => {
        await requireAdmin(deps, context.actor.userId);
        return manage(async () => {
          const account = await findAccount(deps.prisma, input.email);
          return toStatus(
            account,
            await setModelCreditCap(deps.prisma, account.id, null, context.actor.userId),
          );
        });
      }),
    },
  };
}
