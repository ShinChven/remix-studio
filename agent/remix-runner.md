# Remix Runner

Users can run models on their own machines. A separate program, Remix Runner (Python), signs in, asks
for jobs, and uploads the results. The server never connects to a runner.

## Where things are

| Part | Place |
|---|---|
| Messages, checked with zod | `server/runners/protocol.ts` (Python twin: `protocol.py` in the runner) |
| Queue: sessions, claims, leases, retries, sweeps | `server/runners/task-queue.ts` |
| Job to task and back, saving to the album | `server/runners/runner-jobs.ts` |
| Reference files for a task | `server/runners/task-files.ts` |
| Sign-in (`client_credentials`) | `server/runners/credentials.ts`, called from `server/routes/oauth.ts` |
| Authorizing a runner through a link (device flow with PKCE) | `server/runners/authorizations.ts`; page in `server/routes/authorize-page.ts` |
| Runner API, `/api/runner/v1` | `server/routes/runner-api.ts` |
| User and admin API | `server/routes/runners.ts`, `server/runners/runner-service.ts` |
| Pages | `src/v2/components/runners/`, shown as the Runners tab of `src/v2/pages/ConnectedApps.tsx` |

The sign-in requests, answers and security rules are in `mcp-oauth-implementation.md`, section 1.4. The user guide is
`docs-site/integrations/remix-runner.md`.

## Rules

- **All state is in PostgreSQL** (`Runner`, `RunnerTask`, `RunnerTaskLog`). A restart loses nothing.
  Only waiting claims live in memory, and they do not poll the database.
- **A user's jobs go only to that user's runners.** Every query filters by `userId`. Anything else
  answers "not found".
- **Every claim raises `attempt`.** Calls with an older attempt get `410 Gone`, so a runner that comes
  back late cannot overwrite a newer result.
- The token scope `runner:work` opens only `/api/runner/v1`, never `/mcp` or `/api/open`.
- A runner authorized through a link has access for the time its user chose, 30 days by default
  (`OAuthClient.clientSecretExpiresAt`). One added by hand has no end. No access token outlasts it.
- The link carries only a request ID. The device code and PKCE verifier stay with the runner, and the
  credential is created when the runner collects it, never stored in readable form.
- The same `installationId` renews the same runner. One that starts with `temporary-` (Colab) takes over
  the user's earlier temporary runner if that is offline.
- The two Colab cells in `src/v2/components/runners/colab.ts` match the ones in the runner's README.
- Prompts, tokens and secrets are never logged. Secrets and tokens are stored as hashes.
- Each user has one provider of type `RemixRunner`, made with their first runner. Its models are what
  the runners report, not `PROVIDER_MODELS_MAP`. Use `getAllProviderModels` to include them.
- A model is `<id>@<version>`. Two versions are two models, and a job runs only on a runner with its own.
- **LoRAs** live on the runners. A LoRA's key is the SHA-256 of its file. `Runner.loraKeys` holds what a session offers
  and `RunnerTask.loraKeys` what a task needs, as `<model>@<version>#<key>`; every query that matches by `modelKeys`
  must also match these (`task."loraKeys" <@ runner."loraKeys"`). The picker shows the LoRAs of all runners together,
  unlike options, which are cut down to what all support. They travel in the task's `options`, because a runner too old
  for them refuses unknown options but ignores unknown fields elsewhere.
- A LoRA step is a workflow item of type `lora` with `runnerLora` (`src/lib/runnerLoras.ts`, `RunnerLoraStep.tsx`), and
  `runner_lora` in MCP. It shares nothing with Civitai's LoRAs, which are type `model` items, and `lora` in MCP.
- **Upscalers** have `task: 'upscale'` in their manifest and `ModelConfig`. They take exactly one file of their category
  and no prompt, their qualities (or resolutions) are scales, and they have no aspect ratio or duration. A job is sent
  without those, and the album item gets its ratio from the size the runner reports. Drafts drop text steps, and
  `composeDraftJobs` answers `upscale_one_input` when a combination does not have exactly one file.
- **Cancelling** (`RunnerJobs.cancelJobs`, `POST /api/runners/jobs/cancel`) sets the task to `cancelled` and its job to
  `draft`. The runner learns of it from `cancelled` in its next heartbeat answer, or from `410 Gone`. A completed task
  is never cancelled, so its result is still saved.
- Results are saved two at a time, because making thumbnails needs the whole image in memory.

## Tests

`tests/integration/runners.test.ts` uses fake runners against the real API.
`npm run test:runner-load` simulates 500 runners and a server restart, in about 90 seconds. Start with
a fresh storage container: S3Mock slows down a lot as files pile up.
