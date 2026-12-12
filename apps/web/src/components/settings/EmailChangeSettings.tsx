import { Trans, useLingui } from "@lingui/react/macro";
import type {
  EmailChangeBlock,
  EmailChangeCapability,
  EmailChangeProblem,
} from "@rakazo/contracts";
import { Button, Field, FieldError, FieldLabel, FormActions, Input, toast } from "@rakazo/ui-web";
import { useEffect, useId, useRef, useState } from "react";
import {
  cancelEmailChange,
  confirmEmailChange,
  fetchEmailChangeCapability,
  isEmailChangeProblemError,
  requestEmailChange,
} from "../../lib/auth/account-email";
import { signOut } from "../../lib/auth/sign-out";
import { errorText } from "../../lib/query/user-error";
import { Notice } from "../Notice";
import { SettingsRow } from "./SettingsRows";

type LoadState =
  | { kind: "loading" }
  | { kind: "unsupported" }
  | { kind: "error"; message: string }
  | { kind: "ready"; capability: EmailChangeCapability };

type ProblemState = { message: string; problem: EmailChangeProblem | null };

function problemState(error: unknown, fallback: string): ProblemState {
  if (isEmailChangeProblemError(error)) {
    return { message: error.problem.message, problem: error.problem };
  }
  return { message: errorText(error, fallback), problem: null };
}

function formatExpiry(value: string | null): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(
    date,
  );
}

/**
 * Settings → Account → Email. The new address is verified by a code pasted from its mailbox;
 * every change needs the current password, and a successful change revokes all sessions.
 */
export function EmailChangeSettings({ email }: { email?: string | null }) {
  const { t } = useLingui();
  const [load, setLoad] = useState<LoadState>({ kind: "loading" });
  const [formOpen, setFormOpen] = useState(false);
  const [newEmail, setNewEmail] = useState("");
  const [password, setPassword] = useState("");
  const [lastRequestedEmail, setLastRequestedEmail] = useState("");
  const [code, setCode] = useState("");
  const [sending, setSending] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [requestProblem, setRequestProblem] = useState<ProblemState | null>(null);
  const [confirmProblem, setConfirmProblem] = useState<ProblemState | null>(null);
  const [sentNotice, setSentNotice] = useState<string | null>(null);
  const [changedEmail, setChangedEmail] = useState<string | null>(null);
  const [focusCode, setFocusCode] = useState(0);
  const codeRef = useRef<HTMLInputElement>(null);
  const emailId = useId();
  const passwordId = useId();
  const codeId = useId();

  useEffect(() => {
    let active = true;
    void fetchEmailChangeCapability().then(
      (capability) => {
        if (!active) return;
        setLoad(capability ? { kind: "ready", capability } : { kind: "unsupported" });
      },
      (error: unknown) => {
        if (!active) return;
        setLoad({
          kind: "error",
          message: error instanceof Error ? error.message : "",
        });
      },
    );
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (focusCode > 0) codeRef.current?.focus();
  }, [focusCode]);

  const capability = load.kind === "ready" ? load.capability : null;
  const currentEmail = capability?.currentEmail || email || "";
  const pending = Boolean(capability?.pendingEmailMasked && capability.pendingExpiresAt);
  const masked = capability?.pendingEmailMasked ?? "";

  const blockText: Record<EmailChangeBlock, string> = {
    mail_not_configured: t`This server can't send email, so the new address can't be verified.`,
    sso_managed: t`Your organization manages this sign-in, including its email. Change it there.`,
    password_required: t`Changing email needs an account with a password. This account signs in another way.`,
    admin_email: t`This address is the server admin. It can't change until the operator sets a stable admin account.`,
  };

  async function reload() {
    setLoad({ kind: "loading" });
    try {
      const next = await fetchEmailChangeCapability();
      setLoad(next ? { kind: "ready", capability: next } : { kind: "unsupported" });
    } catch (error) {
      setLoad({
        kind: "error",
        message: error instanceof Error ? error.message : "",
      });
    }
  }

  function updateCapability(patch: Partial<EmailChangeCapability>) {
    setLoad((current) =>
      current.kind === "ready"
        ? { kind: "ready", capability: { ...current.capability, ...patch } }
        : current,
    );
  }

  function openRequest() {
    setFormOpen(true);
    setNewEmail("");
    setPassword("");
    setRequestProblem(null);
  }

  function openResend() {
    setFormOpen(true);
    setNewEmail(lastRequestedEmail);
    setPassword("");
    setRequestProblem(null);
  }

  function closeForm() {
    setFormOpen(false);
    setPassword("");
    setRequestProblem(null);
    if (!pending) setNewEmail("");
  }

  async function submitRequest(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!capability || sending) return;
    const address = newEmail.trim();
    if (!address || !password) return;
    setSending(true);
    setRequestProblem(null);
    try {
      const output = await requestEmailChange({
        newEmail: address,
        currentPassword: password,
      });
      updateCapability({
        pendingEmailMasked: output.pendingEmailMasked,
        pendingExpiresAt: output.expiresAt,
      });
      setLastRequestedEmail(address);
      setFormOpen(false);
      setPassword("");
      setCode("");
      setConfirmProblem(null);
      setChangedEmail(null);
      setSentNotice(output.pendingEmailMasked);
      setFocusCode((value) => value + 1);
    } catch (error) {
      setRequestProblem(problemState(error, t`Could not send the code`));
    } finally {
      setSending(false);
    }
  }

  async function cancelRequest() {
    if (canceling) return;
    setCanceling(true);
    setConfirmProblem(null);
    try {
      await cancelEmailChange();
      updateCapability({ pendingEmailMasked: null, pendingExpiresAt: null });
      setCode("");
      setFormOpen(false);
      setPassword("");
      setSentNotice(null);
      toast.success(t`Request cancelled`);
    } catch (error) {
      setConfirmProblem(problemState(error, t`Could not cancel the request`));
    } finally {
      setCanceling(false);
    }
  }

  async function confirmCode(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (confirming) return;
    const token = code.trim();
    if (token.length < 20) {
      setConfirmProblem({ message: t`Paste the full code from the email.`, problem: null });
      return;
    }
    setConfirming(true);
    setConfirmProblem(null);
    try {
      const result = await confirmEmailChange(token);
      setChangedEmail(result.email);
      // All sessions were revoked, so the only useful next step is signing in again.
      void signOut("/sign-in");
    } catch (error) {
      setConfirming(false);
      setConfirmProblem(problemState(error, t`Could not confirm the new email`));
      if (
        isEmailChangeProblemError(error) &&
        (error.problem.code === "TOKEN_EXPIRED" ||
          error.problem.code === "TOKEN_USED" ||
          error.problem.code === "TOKEN_STALE")
      ) {
        setCode("");
      }
    }
  }

  const requestCode = requestProblem?.problem?.code;
  const emailProblem =
    requestCode === "EMAIL_SAME" ||
    requestCode === "EMAIL_IN_USE" ||
    requestCode === "EMAIL_NOT_ALLOWED"
      ? requestProblem?.message
      : null;
  const passwordProblem = requestCode === "INVALID_PASSWORD" ? requestProblem?.message : null;
  const expiry = formatExpiry(capability?.pendingExpiresAt ?? null);

  const control = (() => {
    if (load.kind === "loading") {
      return (
        <Button variant="secondary" size="sm" disabled aria-busy="true">
          <Trans>Change email</Trans>
        </Button>
      );
    }
    if (load.kind === "error") {
      return (
        <Button variant="secondary" size="sm" disabled>
          <Trans>Change email</Trans>
        </Button>
      );
    }
    if (load.kind === "unsupported") return null;
    if (!capability?.available) {
      return (
        <Button variant="secondary" size="sm" disabled>
          <Trans>Change email</Trans>
        </Button>
      );
    }
    if (pending || formOpen || changedEmail) return null;
    return (
      <Button variant="secondary" size="sm" onClick={openRequest}>
        <Trans>Change email</Trans>
      </Button>
    );
  })();

  let body = null;
  if (load.kind === "error") {
    body = (
      <div className="mt-3 space-y-3">
        <Notice tone="error">{load.message || t`Could not load email settings.`}</Notice>
        <Button type="button" variant="secondary" size="sm" onClick={() => void reload()}>
          <Trans>Try again</Trans>
        </Button>
      </div>
    );
  } else if (load.kind === "unsupported") {
    body = (
      <p className="mt-1 text-body-sm text-muted-foreground">
        <Trans>Changing email isn't available on this server.</Trans>
      </p>
    );
  } else if (load.kind === "ready" && !load.capability.available) {
    body = (
      <Notice tone="warning" className="mt-3">
        <span className="block">{blockText[load.capability.reason ?? "mail_not_configured"]}</span>
        {load.capability.action ? (
          <span className="mt-1.5 block whitespace-pre-line">{load.capability.action}</span>
        ) : null}
      </Notice>
    );
  } else if (changedEmail) {
    body = (
      <Notice tone="success" className="mt-3">
        <Trans>Email changed to {changedEmail}. Sign in again with the new address.</Trans>
      </Notice>
    );
  } else if (formOpen) {
    body = (
      <form
        className="mt-3"
        onSubmit={(event) => void submitRequest(event)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !sending) {
            event.stopPropagation();
            closeForm();
          }
        }}
      >
        <p className="mb-3 text-body-sm text-muted-foreground">
          {pending ? (
            <Trans>Confirm with your current password to send a new code.</Trans>
          ) : (
            <Trans>We'll send a code to the new address. Confirm with your current password.</Trans>
          )}
        </p>
        <div className="grid gap-3">
          <Field>
            <FieldLabel htmlFor={emailId}>
              <Trans>New email</Trans>
            </FieldLabel>
            <Input
              id={emailId}
              type="email"
              autoComplete="email"
              autoFocus
              required
              maxLength={254}
              value={newEmail}
              disabled={sending}
              onChange={(event) => {
                setNewEmail(event.target.value);
                setRequestProblem(null);
              }}
            />
            {emailProblem ? <FieldError>{emailProblem}</FieldError> : null}
          </Field>
          <Field>
            <FieldLabel htmlFor={passwordId}>
              <Trans>Current password</Trans>
            </FieldLabel>
            <Input
              id={passwordId}
              type="password"
              autoComplete="current-password"
              required
              maxLength={256}
              value={password}
              disabled={sending}
              onChange={(event) => {
                setPassword(event.target.value);
                setRequestProblem(null);
              }}
            />
            {passwordProblem ? <FieldError>{passwordProblem}</FieldError> : null}
          </Field>
        </div>
        {requestProblem && !emailProblem && !passwordProblem ? (
          <Notice tone="error" className="mt-3">
            <span className="block">{requestProblem.message}</span>
            {requestProblem.problem?.action ? (
              <span className="mt-1.5 block whitespace-pre-line">
                {requestProblem.problem.action}
              </span>
            ) : null}
          </Notice>
        ) : requestProblem?.problem?.action ? (
          <Notice tone="error" className="mt-3">
            <span className="block whitespace-pre-line">{requestProblem.problem.action}</span>
          </Notice>
        ) : null}
        <FormActions className="mt-4">
          <Button type="button" variant="ghost" disabled={sending} onClick={closeForm}>
            <Trans>Cancel</Trans>
          </Button>
          <Button type="submit" disabled={sending || !newEmail.trim() || !password}>
            {sending ? <Trans>Sending…</Trans> : <Trans>Send code</Trans>}
          </Button>
        </FormActions>
      </form>
    );
  } else if (pending && capability) {
    body = (
      <div className="mt-3 space-y-2">
        {sentNotice ? (
          <Notice tone="success">
            <Trans>Code sent to {sentNotice}. Paste it below.</Trans>
          </Notice>
        ) : (
          <p className="text-body-sm text-muted-foreground">
            <Trans>A code is waiting for {masked}. Paste it below to finish.</Trans>
          </p>
        )}
        {expiry ? (
          <p className="text-body-sm text-muted-foreground">
            <Trans>It expires {expiry}.</Trans>
          </p>
        ) : null}
        {confirmProblem ? (
          <Notice tone="error">
            <span className="block">{confirmProblem.message}</span>
            {confirmProblem.problem?.action ? (
              <span className="mt-1.5 block whitespace-pre-line">
                {confirmProblem.problem.action}
              </span>
            ) : null}
          </Notice>
        ) : null}
        <form
          onSubmit={(event) => void confirmCode(event)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !confirming) {
              event.stopPropagation();
              setCode("");
            }
          }}
        >
          <Field>
            <FieldLabel htmlFor={codeId}>
              <Trans>Code from the email</Trans>
            </FieldLabel>
            <Input
              ref={codeRef}
              id={codeId}
              type="text"
              autoComplete="one-time-code"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              className="font-mono tracking-wide"
              maxLength={512}
              value={code}
              disabled={confirming || canceling}
              onChange={(event) => {
                setCode(event.target.value);
                setConfirmProblem(null);
              }}
            />
            <p className="mt-1 text-body-sm text-muted-foreground">
              <Trans>Paste the code sent to {masked}.</Trans>
            </p>
          </Field>
          <FormActions className="mt-4">
            <Button
              type="button"
              variant="ghost"
              disabled={confirming || canceling}
              onClick={() => void cancelRequest()}
            >
              {canceling ? <Trans>Cancelling…</Trans> : <Trans>Cancel request</Trans>}
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={confirming || canceling}
              onClick={openResend}
            >
              <Trans>Send a new code</Trans>
            </Button>
            <Button type="submit" disabled={confirming || canceling || !code.trim()}>
              {confirming ? <Trans>Confirming…</Trans> : <Trans>Confirm</Trans>}
            </Button>
          </FormActions>
        </form>
      </div>
    );
  }

  return (
    <SettingsRow
      label={<Trans>Email</Trans>}
      description={currentEmail || undefined}
      control={control}
    >
      {body}
    </SettingsRow>
  );
}
