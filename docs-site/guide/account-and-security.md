# Accounts & Security

Remix Studio is a multi-user application even when deployed for one person. Libraries, projects, providers, campaigns, exports, trash, assistant conversations, automation tokens, linked TVs and devices, notification subscriptions, and preferences such as the auto-tagging model are scoped to the authenticated user.

## Account Status and Roles

See [Administration](/operations/administration) for invite creation, account status, storage decisions and orphaned archive cleanup. Review [Connected apps](/integrations/connected-apps) to revoke grants or replace tokens.

Users have an `admin` or `user` role and an `active` or `disabled` status.

Admins can:

- Create and manage invite codes.
- View users and change account status.
- Reset passwords.
- Set per-user storage limits.

A disabled user cannot sign in or open a live connection (a project page's job feed or the account-wide change feed). Existing access tokens are also checked against current account state, and open live connections re-check it every five minutes.

## Registration and Invites

Self-registration is invite based. An invite has an encrypted/hash-protected code, optional note and expiry, a maximum-use count, and redemption records. Google-based registration still requires a valid invite; Google OAuth is not an unrestricted public-signup switch.

The first administrator can be bootstrapped with `DEFAULT_ADMIN_EMAIL` and `DEFAULT_ADMIN_PASSWORD`. The user is created only when that email does not already exist.

::: warning
Replace the bootstrap password immediately and remove it from long-lived environment files when your deployment process permits. Leaving the same default credentials in every environment increases recovery and disclosure risk.
:::

## Sign-in Methods

### Password

Passwords are hashed with bcrypt and must be at least eight characters when changed. Accounts created through another method may have no password.

You can remove a password only after registering at least one passkey, and the current password is required for the removal. This prevents removing the last usable sign-in method through the account screen.

### Google

Google OAuth can sign in an existing account and complete invite-based registration. Configure the client ID, secret, and exact callback described in [Configuration](/guide/configuration).

### Passkeys

Passkeys use WebAuthn for passwordless sign-in. Register and name one or more credentials under **Account → Security**; the account page shows creation and last-used times and lets you revoke a credential.

WebAuthn validates:

- `WEBAUTHN_RP_ID` — public host only, with no scheme or port.
- `WEBAUTHN_ORIGIN` — exact browser origin including scheme and any non-default port.
- `WEBAUTHN_RP_NAME` — display name shown by the authenticator.

Changing the public domain requires corresponding WebAuthn configuration and may make previously registered credentials unusable on the new relying party.

### TOTP Two-Factor Authentication

TOTP 2FA adds a six-digit authenticator code to password sign-in. Setup uses a temporary secret and QR code, then requires a valid code before activation. Disabling 2FA requires a current TOTP code and, when the account has a password, that password too.

Passkey sign-in is already possession-based and follows the WebAuthn flow rather than the password-plus-TOTP flow.

## Sessions

Successful sign-in sets two HttpOnly, `SameSite=Lax` cookies:

- A short-lived signed access token.
- A database-backed refresh token with a 30-day expiry.

Refresh tokens rotate. The previous row is retained briefly as a rotation tombstone so a lost/concurrent response can be recovered inside a grace window. Reuse outside that window deletes the rotation chain and requires a new sign-in.

Access tokens include the user's session version. Security-sensitive admin/password/status operations can increment that version, invalidating older tokens. Normal application upgrades do **not** inherently invalidate every session; specific historical migrations or security releases may do so and are called out in release notes.

Signing out deletes the current refresh-token chain on a best-effort basis and clears both cookies. Expired sessions and old rotation tombstones are cleaned periodically.

When a session has expired, the sign-in page remembers the page you were opening — a project link or a TV link code — and returns you to it after you sign in.

## Rate Limiting and Proxies

Password login is limited three ways: per client address and email, per email from any address, and per client address across all emails. The per-address limit applies only when `TRUST_PROXY` is set, since the app cannot otherwise tell clients apart. A correct password clears that account's failed attempts but not the address's. 2FA codes are limited per sign-in attempt and per user, and signed-in actions that ask for the current password or a 2FA code again (changing or removing the password, setting up, enabling or disabling 2FA) are limited per user.

Behind a reverse proxy, set `TRUST_PROXY` to the number of proxies in front of the app; see [Configuration](/guide/configuration).

Rate-limit state is per server process. For a multi-instance public deployment, add upstream rate limiting at the load balancer or gateway.

## Provider and External Tokens

Provider credentials, social/store access tokens, connected-service refresh tokens, and the private key the server signs push notifications with are encrypted at rest. Their recoverability depends on `PROVIDER_ENCRYPTION_KEY`, which must remain stable and be backed up separately from PostgreSQL.

A ComfyUI project's optional access password is the exception: it is stored on the project as typed, masked in the form but not encrypted, and is left out of project bundles. Use a password you use nowhere else.

Personal access tokens are stored as hashes and displayed only at creation. Each OAuth grant and personal access token carries scopes: `mcp:tools` for MCP, and `library:read`, `library:write`, `album:read`, `album:write` for the [open API](/integrations/open-api). Review what each app may do, and revoke unused tokens and apps, under **Connected apps**.

## Runner Access

Available from 2.11.0. See [Runner limits](/operations/administration#runner-limits) for administrator settings.

A [runner](/integrations/remix-runner) signs in with a client ID and secret of its own. One authorized through a link has access for the time its user chose, 30 days by default; one added by hand has access until it is removed. The secret is stored as a hash, its access tokens last at most an hour, and they open only the runner API: never the web app, the open API or MCP. Check expiry, pause or remove machines under **Connected apps → Runners**. [Renew from the machine](/integrations/remix-runner#when-access-ends).

## TV and Device Tokens

TVs, WebDAV clients and DLNA servers are managed under **Account → TV & devices**. Each device gets its own token, limited to every active project or a fixed list, and the token only opens the protocol it was issued for: a TV-mode token cannot sign in to WebDAV, and neither opens the web app. Only a hash of each token is stored, removing a device revokes it at once, and a disabled account's devices stop working. Access is read-only. DLNA has no authentication at all, so it is off unless `DLNA_ENABLED` is set; see [TV, WebDAV & DLNA](/integrations/tv-and-devices) before enabling it.

## Storage Limits

Every user has a byte limit. Storage analysis includes projects, campaigns, libraries, export archives, trash, and files an MCP client has staged for upload but not yet attached. Generation and export routes perform preflight estimates before accepting work, while admins can change the underlying limit.

See [Storage](/concepts/storage) for what is counted and where estimates can differ from final output size.

## Deployment Checklist

- Use HTTPS for cookies, OAuth callbacks, passkeys, and PWA features.
- Set strong, unique `JWT_SECRET` and `PROVIDER_ENCRYPTION_KEY` values.
- Keep the encryption key out of the database backup and store a recoverable secret backup.
- Configure exact public `APP_URL`, WebAuthn origin/RP ID, and OAuth callbacks.
- Restrict `/api/internal/*` at the proxy if the deployment is public.
- Set `TRUST_PROXY` to the number of controlled proxies in front of the app, and leave it unset without one.
- Leave `DLNA_ENABLED` off unless every device on the LAN may browse the albums it publishes, and never forward `DLNA_HTTP_PORT`.
- Disable unused accounts and revoke unused passkeys, MCP tokens, social channels, and store connections.
