# Admin identity

Server admins review plugin submissions, add stdio MCP servers, choose the deployment model, and
grant free access. Two settings name them, and `RAKAZO_ADMIN_USER_ID` wins:

```env
# Recommended: the account's stable user id. Only this account is admin.
RAKAZO_ADMIN_USER_ID=user_abc123
# Legacy fallback, used only when the id above is unset.
RAKAZO_ADMIN_EMAILS=admin@example.com
```

When `RAKAZO_ADMIN_USER_ID` is set, `RAKAZO_ADMIN_EMAILS` is ignored for authorization and for
admin email notices. The named account must have a verified email; if the id matches no account, or
its email is unverified, the server has no admin by design (fail closed). Never add the new address
to the legacy list to work around this.

## Migrate an existing deployment

1. Find the intended admin account's stable user id from a read-only database snapshot:
   `SELECT id, email FROM "user" WHERE email = '<address>';`
2. Set `RAKAZO_ADMIN_USER_ID=<id>` in the API and worker environment, then restart both.
3. Sign in as that account and confirm `/admin` and its actions work.
4. Once confirmed, remove `RAKAZO_ADMIN_EMAILS` (or keep it as a dormant fallback). A stale address
   left in the list is a takeover risk if the mailbox is released.

## Email-change continuity

The user id survives an email change, so set the stable id **before** the admin changes address.
After the change completes, remove the old address from `RAKAZO_ADMIN_EMAILS`, the signup allowlist,
access grants, and pending invitations. Admin notices then follow the new verified address
automatically. If SMTP is not configured, the in-app change is unavailable; do not edit
`user.email` by hand.
