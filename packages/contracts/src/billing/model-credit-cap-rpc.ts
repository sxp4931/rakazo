import { oc } from "@orpc/contract";
import * as z from "zod";
import { Id } from "../ids.js";

/**
 * An operator's total hosted model-credit ceiling, in millionths of a US dollar. `capMicros`
 * is null when the account has no cap; `remainingMicros` is null only then.
 */
const ModelCreditCapStatusSchema = z.object({
  account: z.object({ id: Id, name: z.string(), email: z.string() }),
  capMicros: z.number().int().nonnegative().nullable(),
  committedMicros: z.number().int().nonnegative(),
  remainingMicros: z.number().int().nonnegative().nullable(),
});

export type ModelCreditCapStatus = z.infer<typeof ModelCreditCapStatusSchema>;

const AccountEmail = z.object({ email: z.email().max(254) }).strict();

export const modelCreditCapRpc = {
  /** Admins only: read, set, or clear the recorded hosted model-credit ceiling for one account. */
  modelCreditCap: {
    status: oc.input(AccountEmail).output(ModelCreditCapStatusSchema),
    set: oc
      .input(
        AccountEmail.extend({
          capMicros: z.number().int().nonnegative().max(10_000_000_000),
        }).strict(),
      )
      .output(ModelCreditCapStatusSchema),
    /** A null ceiling, not a zero one. */
    clear: oc.input(AccountEmail).output(ModelCreditCapStatusSchema),
  },
};
