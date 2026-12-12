import { Trans } from "@lingui/react/macro";
import { Link } from "react-router-dom";

/** Closed signup still admits an invited address; the mailed code is pasted on its own page. */
export function InvitationEntry() {
  return (
    <p className="mt-8 text-center text-muted-foreground">
      <Trans>Have an invitation code?</Trans>{" "}
      <Link to="/register-invite" className="font-medium text-foreground">
        <Trans>Create your account</Trans>
      </Link>
    </p>
  );
}
