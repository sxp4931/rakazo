import { Trans, useLingui } from "@lingui/react/macro";
import type { ModelCreditCapStatus } from "@rakazo/contracts";
import {
  Button,
  buttonVariants,
  Field,
  FieldError,
  FieldLabel,
  FormActions,
  Input,
  SectionHeading,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft } from "lucide-react";
import type { FormEvent } from "react";
import { useState } from "react";
import { Link, Navigate } from "react-router-dom";
import { ErrorNotice } from "../../components/ErrorNotice";
import { PageLoading } from "../../components/PageLoading";
import { SettingsGroup, SettingsRow } from "../../components/settings/SettingsRows";
import { WindowChrome } from "../../components/WindowChrome";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorDetails } from "../../lib/query/user-error";

const MAX_CAP_MICROS = 10_000_000_000;

/** Dollars with up to six decimals, as the operator command accepts. */
function parseCapMicros(text: string): number | null {
  const trimmed = text.trim();
  if (!/^(?:0|[1-9]\d{0,4})(?:\.\d{1,6})?$/.test(trimmed)) return null;
  const [whole = "0", fraction = ""] = trimmed.split(".");
  const micros = Number(whole) * 1_000_000 + Number(fraction.padEnd(6, "0"));
  return micros <= MAX_CAP_MICROS ? micros : null;
}

function formatMicros(micros: number, locale: string) {
  return new Intl.NumberFormat(locale || "en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
  }).format(micros / 1_000_000);
}

export function AdminModelCreditCapPage() {
  const { t } = useLingui();
  const me = useQuery(useSpaceQueries().me.queryOptions());
  if (me.isPending) return <PageLoading />;
  if (!me.data?.isAdmin) return <Navigate to="/app" replace />;
  return (
    <div className="flex h-full min-w-0 flex-col overflow-hidden bg-background text-foreground">
      <WindowChrome />
      <header className="flex items-center gap-3 border-b px-4 py-3">
        <Link
          to="/admin"
          className={buttonVariants({ variant: "ghost", size: "icon" })}
          aria-label={t`Back`}
        >
          <ChevronLeft className="rtl:rotate-180" />
        </Link>
        <SectionHeading as="h2" className="flex-1">
          <Trans>Model credit caps</Trans>
        </SectionHeading>
      </header>
      <main className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl px-4 py-6">
          <CapLookup />
        </div>
      </main>
    </div>
  );
}

function CapLookup() {
  const { t, i18n } = useLingui();
  const queries = useSpaceQueries();
  const [email, setEmail] = useState("");
  const [lookup, setLookup] = useState("");
  const read = useQuery({
    ...queries.modelCreditCap.status.queryOptions({ input: { email: lookup } }),
    enabled: lookup !== "",
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    setLookup(email.trim());
  }

  return (
    <>
      <form onSubmit={submit} className="flex flex-wrap items-end gap-3">
        <Field className="min-w-64 flex-1">
          <FieldLabel htmlFor="credit-cap-email">
            <Trans>Account email</Trans>
          </FieldLabel>
          <Input
            id="credit-cap-email"
            type="email"
            value={email}
            maxLength={254}
            required
            onChange={(event) => setEmail(event.target.value)}
          />
        </Field>
        <Button type="submit" disabled={!email.trim()}>
          <Trans>Look up</Trans>
        </Button>
      </form>

      {lookup === "" ? (
        <p className="mt-6 text-body-sm text-muted-foreground">
          <Trans>Look up an account to see its hosted model-credit cap.</Trans>
        </p>
      ) : read.isPending ? (
        <div className="grid place-items-center py-10">
          <span role="status" className="text-body-sm text-muted-foreground">
            <Trans>Loading…</Trans>
          </span>
        </div>
      ) : read.isError ? (
        <div className="mt-6">
          <ErrorNotice error={errorDetails(read.error, t`Couldn't load this cap`)}>
            <Button
              variant="outline"
              size="sm"
              disabled={read.isFetching}
              onClick={() => void read.refetch()}
            >
              <Trans>Retry</Trans>
            </Button>
          </ErrorNotice>
        </div>
      ) : read.data ? (
        <CapDetails status={read.data} key={read.data.account.id} locale={i18n.locale} />
      ) : null}
    </>
  );
}

function CapDetails({ status, locale }: { status: ModelCreditCapStatus; locale: string }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const [editing, setEditing] = useState(false);
  const [amountText, setAmountText] = useState("");
  const amount = parseCapMicros(amountText);
  const read = queries.modelCreditCap.status.queryOptions({
    input: { email: status.account.email },
  });
  const save = useSave({
    save: (input: { email: string; capMicros: number | null }, rpc) =>
      input.capMicros === null
        ? rpc.modelCreditCap.clear({ email: input.email })
        : rpc.modelCreditCap.set({ email: input.email, capMicros: input.capMicros }),
    stale: [read.queryKey],
    onSaved: () => {
      setEditing(false);
      setAmountText("");
    },
    failed: t`Could not save the model credit cap`,
  });

  function edit() {
    setEditing(true);
    setAmountText(status.capMicros === null ? "" : String(status.capMicros / 1_000_000));
    save.reset();
  }

  return (
    <div className="mt-6 space-y-4">
      <SettingsGroup title={status.account.name || status.account.email}>
        <SettingsRow label={<Trans>Email</Trans>} control={status.account.email} />
        <SettingsRow
          label={<Trans>Cap</Trans>}
          control={
            status.capMicros === null ? (
              <span data-testid="credit-cap-value">
                <Trans>No cap</Trans>
              </span>
            ) : (
              <span data-testid="credit-cap-value">{formatMicros(status.capMicros, locale)}</span>
            )
          }
        />
        <SettingsRow
          label={<Trans>Recorded usage</Trans>}
          description={<Trans>Includes pending reservations.</Trans>}
          control={formatMicros(status.committedMicros, locale)}
        />
        <SettingsRow
          label={<Trans>Remaining</Trans>}
          control={
            status.remainingMicros === null ? (
              <span>
                <Trans>Unlimited by cap</Trans>
              </span>
            ) : (
              formatMicros(status.remainingMicros, locale)
            )
          }
        />
        <SettingsRow
          label={<Trans>Cap changes</Trans>}
          control={
            editing ? null : (
              <Button variant="secondary" size="sm" disabled={save.pending} onClick={edit}>
                {status.capMicros === null ? <Trans>Set cap</Trans> : <Trans>Change cap</Trans>}
              </Button>
            )
          }
        >
          {editing ? (
            <form
              className="mt-2 space-y-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (amount !== null) save.run({ email: status.account.email, capMicros: amount });
              }}
            >
              <Field>
                <FieldLabel htmlFor="credit-cap-amount">
                  <Trans>Cap (USD)</Trans>
                </FieldLabel>
                <Input
                  id="credit-cap-amount"
                  inputMode="decimal"
                  className="w-40"
                  value={amountText}
                  disabled={save.pending}
                  autoFocus
                  onChange={(event) => setAmountText(event.target.value)}
                />
                {amountText.trim() !== "" && amount === null ? (
                  <FieldError>
                    <Trans>Enter an amount from 0 to 10,000.</Trans>
                  </FieldError>
                ) : null}
              </Field>
              <FormActions
                destructive={
                  status.capMicros === null ? null : (
                    <Button
                      type="button"
                      variant="destructive-secondary"
                      size="sm"
                      disabled={save.pending}
                      onClick={() => save.run({ email: status.account.email, capMicros: null })}
                    >
                      <Trans>Remove cap</Trans>
                    </Button>
                  )
                }
              >
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={save.pending}
                  onClick={() => setEditing(false)}
                >
                  <Trans>Cancel</Trans>
                </Button>
                <Button type="submit" size="sm" disabled={save.pending || amount === null}>
                  <Trans>Save cap</Trans>
                </Button>
              </FormActions>
            </form>
          ) : null}
        </SettingsRow>
      </SettingsGroup>
      <SectionHeading variant="heading">
        <Trans>Scope</Trans>
      </SectionHeading>
      <p className="text-body-sm text-muted-foreground">
        <Trans>
          Counts hosted model-credit usage recorded per user across every Space and bot. It is not a
          payment, spending limit, balance, or subscription, and purchases cannot lift it. Usage
          recorded before per-user journaling is excluded.
        </Trans>
      </p>
    </div>
  );
}
