import { Trans, useLingui } from "@lingui/react/macro";
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "@rakazo/core";
import { Button, Field, FieldGroup, FieldLabel, Input } from "@rakazo/ui-web";
import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Notice } from "../../components/Notice";
import { redeemRegistrationInvitation } from "../../lib/auth/registration-invitations";
import { useSave } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import { AuthFrame, submitClass } from "./Auth";

/** The code is mailed to the invited address, so it is pasted here rather than carried in a URL. */
export function RegisterInvitePage() {
  const { t } = useLingui();
  const navigate = useNavigate();
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [created, setCreated] = useState(false);
  const redeem = useSave({
    save: (input: { email: string; name: string; password: string; code: string }) =>
      redeemRegistrationInvitation(input),
    onSaved: () => setCreated(true),
  });

  function update(set: (value: string) => void, value: string) {
    set(value);
    redeem.reset();
  }

  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (redeem.pending) return;
    const trimmedEmail = email.trim();
    const trimmedCode = code.trim();
    if (!trimmedEmail || !password || !trimmedCode) return;
    redeem.run({
      email: trimmedEmail,
      name: name.trim() || trimmedEmail.split("@")[0] || "User",
      password,
      code: trimmedCode,
    });
  }

  if (created) {
    return (
      <AuthFrame
        title={<Trans>Account created</Trans>}
        onSubmit={(event) => {
          event.preventDefault();
          navigate("/sign-in", { replace: true });
        }}
      >
        <p className="w-full text-center text-muted-foreground">
          <Trans>Sign in with your new email and password.</Trans>
        </p>
        <Button type="submit" size="xl" className={submitClass}>
          <Trans>Sign in</Trans>
        </Button>
      </AuthFrame>
    );
  }

  const failure = redeem.error ? errorText(redeem.error, t`Could not create your account`) : null;

  return (
    <AuthFrame title={<Trans>Create your account</Trans>} onSubmit={submit}>
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="invite-email">
            <Trans>Email</Trans>
          </FieldLabel>
          <Input
            id="invite-email"
            name="email"
            type="email"
            autoComplete="username"
            required
            size="xl"
            value={email}
            onChange={(event) => update(setEmail, event.target.value)}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="invite-name">
            <Trans>Name</Trans>
          </FieldLabel>
          <Input
            id="invite-name"
            name="name"
            autoComplete="name"
            size="xl"
            value={name}
            placeholder={t`Your name`}
            onChange={(event) => update(setName, event.target.value)}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="invite-password">
            <Trans>Password</Trans>
          </FieldLabel>
          <Input
            id="invite-password"
            name="password"
            type="password"
            autoComplete="new-password"
            required
            minLength={MIN_PASSWORD_LENGTH}
            maxLength={MAX_PASSWORD_LENGTH}
            size="xl"
            value={password}
            onChange={(event) => update(setPassword, event.target.value)}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="invite-code">
            <Trans>Invitation code</Trans>
          </FieldLabel>
          <Input
            id="invite-code"
            name="code"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            required
            maxLength={128}
            size="xl"
            className="font-mono"
            value={code}
            placeholder={t`Paste your invitation code`}
            onChange={(event) => update(setCode, event.target.value)}
          />
        </Field>
      </FieldGroup>
      {failure ? (
        <Notice tone="error" className="mt-3 w-full">
          {failure}
        </Notice>
      ) : null}
      <Button type="submit" size="xl" disabled={redeem.pending} className={submitClass}>
        {redeem.pending ? <Trans>Creating…</Trans> : <Trans>Create account</Trans>}
      </Button>
      <p className="mt-8 text-center text-muted-foreground">
        <Trans>Already have an account?</Trans>{" "}
        <Link to="/sign-in" className="font-medium text-foreground">
          <Trans>Sign in</Trans>
        </Link>
      </p>
    </AuthFrame>
  );
}
