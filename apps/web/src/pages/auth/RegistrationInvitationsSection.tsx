import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Field, FieldLabel, Input, SectionHeading, Spinner, toast } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ErrorNotice } from "../../components/ErrorNotice";
import {
  createRegistrationInvitation,
  listRegistrationInvitations,
  revokeRegistrationInvitation,
} from "../../lib/auth/registration-invitations";
import { useQueryUserId, useSave } from "../../lib/query/query";
import { errorDetails, errorText } from "../../lib/query/user-error";

type Change = { email: string } | { revoke: string };

/**
 * The administrator's invitation desk: one address in, the mailed code out. It lives on the
 * admin page so an admin reading the rest of the app as a regular user never sees it.
 */
export function RegistrationInvitationsSection() {
  const { t, i18n } = useLingui();
  const userId = useQueryUserId();
  const queryKey = [`user:${userId ?? ""}`, "admin", "registration-invitations"] as const;
  const invitations = useQuery({ queryKey, queryFn: listRegistrationInvitations });
  const [email, setEmail] = useState("");
  const change = useSave({
    save: (input: Change) =>
      "email" in input
        ? createRegistrationInvitation(input.email)
        : revokeRegistrationInvitation(input.revoke),
    stale: [queryKey],
    onSaved: (_saved, input) => {
      if ("email" in input) setEmail("");
    },
    onFailed: (error, input) =>
      toast.error(
        errorText(
          error,
          "email" in input ? t`Could not send the invitation` : t`Could not revoke the invitation`,
        ),
      ),
  });
  const inviting = change.pending && change.input !== undefined && "email" in change.input;
  const list = invitations.data ?? [];
  // Lingui's default instance has no locale before the app activates one; Intl wants none then.
  const locale = i18n.locale || undefined;

  function invite(event: React.FormEvent) {
    event.preventDefault();
    change.run({ email: email.trim() });
  }

  return (
    <section data-testid="registration-invitations" className="space-y-3">
      <SectionHeading>
        <Trans>Registration invitations</Trans>
      </SectionHeading>
      <form onSubmit={invite} className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <Field className="flex-1">
          <FieldLabel htmlFor="invitation-email">
            <Trans>Email</Trans>
          </FieldLabel>
          <Input
            id="invitation-email"
            type="email"
            value={email}
            maxLength={254}
            required
            onChange={(event) => setEmail(event.target.value)}
          />
        </Field>
        <Button type="submit" disabled={change.pending || !email.trim()}>
          {inviting ? <Trans>Sending…</Trans> : <Trans>Send invitation</Trans>}
        </Button>
      </form>

      {invitations.isPending ? (
        <div className="grid place-items-center py-6">
          <Spinner className="size-5 text-muted-foreground" aria-label={t`Loading…`} />
        </div>
      ) : invitations.isError ? (
        <ErrorNotice error={errorDetails(invitations.error, t`Couldn't load invitations`)}>
          <Button
            variant="outline"
            size="sm"
            disabled={invitations.isFetching}
            onClick={() => void invitations.refetch()}
          >
            <Trans>Retry</Trans>
          </Button>
        </ErrorNotice>
      ) : list.length === 0 ? (
        <p className="text-body-sm text-muted-foreground">
          <Trans>No invitations yet.</Trans>
        </p>
      ) : (
        <ul className="divide-y divide-border rounded-xl border border-border">
          {list.map((item) => (
            <li
              key={item.id}
              aria-label={item.email}
              className="flex items-center gap-3 px-4 py-3 text-body-sm"
            >
              <div className="min-w-0 flex-1">
                <div className="truncate text-body font-medium">{item.email}</div>
                <div className="text-muted-foreground">
                  <Trans>Expires {expiry(item.expiresAt, locale)}</Trans>
                </div>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={change.pending}
                onClick={() => change.run({ revoke: item.id })}
              >
                <Trans>Revoke</Trans>
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** A recorded expiry the browser can parse; anything else is shown as the server sent it. */
function expiry(value: string, locale: string | undefined): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(date);
}
