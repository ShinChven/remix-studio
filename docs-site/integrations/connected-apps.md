# Connect an app or device

Choose the integration by what it should do. A script that only reads a library needs much less access than an agent that edits projects.

| Goal | Start here | Access to grant |
| --- | --- | --- |
| Read a library or add album media over HTTP | [Open API](/integrations/open-api) | Only the library or album read/write scopes you use |
| Let an agent inspect projects and propose changes | [MCP](/integrations/mcp) | MCP tools, with a separate confirmation protocol for changes |
| Run jobs on your machine | [Remix Runner](/integrations/runner) | A dedicated runner credential per machine, from 2.11.0 |
| Collect material from a browser or phone | [Browser extension](/integrations/chrome-extension) or [mobile share](/integrations/mobile-share) | Complete the handoff in the signed-in workspace |
| Browse albums on a device | [TV, WebDAV and DLNA](/integrations/tv-and-devices) | Read-only device access under Account, scoped to projects |

For publishing accounts use [Campaign channels](/concepts/campaigns#connected-channels). Connect a drive or store under [Exports → Releases](/concepts/exports#drive-releases).

## Find and review access

- **Connect** gives client setup instructions. **MCP tools** lists available operations and their inputs. Reviewing the list does not give a client access.
- **Authorized apps** shows grants, scopes and recent use. Use OAuth for an application used by other people. Registering a client and approving access for your account are separate steps.
- **Access tokens** is for personal scripts. Create a separate named token for each purpose. Copy the value immediately into the client's secret store. Lost values must be replaced.
- **Runners** shows your machines, model versions, access expiry and account wait limit. Use [Add runner](/integrations/remix-runner) for a machine, then [verify its model](/integrations/runner-jobs#get-a-model-into-the-picker). Each machine gets its own credential.

## Try a read-only client

In **Access tokens → New token** select only **Read libraries**. [Check the scopes and fetch one library](/integrations/open-api#read-one-library) before adding more permissions. An album request with this token should fail with `403`. A script needing library reads has no reason to request `mcp:tools`, which allows the full MCP tool surface.

For an agent, open the [HTTP walkthrough](/integrations/mcp-http-client#discovering-tools). Discover tools, read the current account, then preview a library creation. Stop at the preview to avoid a write. The Assistant's Auto mode has no effect on external clients.

## Disconnect or replace a credential

Find the matching grant in **Authorized apps** or token in **Access tokens** and revoke it. Check that the old client can no longer make an authenticated request. A revoked token does not remove content previously copied out. For a planned replacement, configure and verify the new token first. If a secret was exposed, revoke it promptly and inspect other grants. For a runner use the [machine menu](/integrations/remix-runner#take-access-away) instead.
