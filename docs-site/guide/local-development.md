# Local Development

Run Remix Studio on your own machine with `npm run dev`, backed by local PostgreSQL and MinIO from Docker Compose.

Studio can run without a GPU. After signing in, [choose where generation happens](/integrations/runner#runner-comfyui-or-civitai). A separate computer can connect to Studio as a Runner. Check [which server address to use](/integrations/remix-runner#choose-the-server-address) if you work across machines.

To try Studio, [create your first project](/guide/first-project) or [find settings and shortcuts](/guide/studio-navigation). If a control is missing, check [Troubleshooting](/operations/troubleshooting).

## Requirements

- **Node.js 22.12 or later** (the Docker image uses Node 26, which is recommended; 20.19 is the oldest version Vite and Prisma accept)
- **Docker** with Docker Compose, for running local PostgreSQL and MinIO
- A provider key for hosted generation. You can start Studio without one.

## 1. Clone the Repository

```bash
git clone https://github.com/ShinChven/remix-studio.git
cd remix-studio
```

## 2. Start Local Services

Check existing services and published ports first. When reusing a compatible PostgreSQL service, point Studio at its own dedicated database. Verify the host, port and database name before any migration. Use the bundled services below only when you need a fresh local setup.

```bash
docker compose up -d postgres minio
```

This starts PostgreSQL on `5432` and MinIO on `9000` with the console on `9001`.

## 3. Install Dependencies

```bash
npm install
```

## 4. Configure Environment Variables

```bash
cp .env.example .env
```

`.env.example` is for host-based local development, where the app runs with `npm run dev` on your machine instead of inside Docker Compose.

If you run `npm run dev` on your host machine, point storage at the host-published MinIO port:

```ini
S3_ENDPOINT=http://localhost:9000
```

::: warning
Use `http://minio:9000` only when the app itself is running inside Docker Compose on the same Docker network.
:::

You should set at least these variables (see the full [Configuration Reference](/guide/configuration)):

- `DATABASE_URL`
- `S3_ENDPOINT`
- `S3_ACCESS_KEY_ID`
- `S3_SECRET_ACCESS_KEY`
- `S3_BUCKET`
- `S3_EXPORT_BUCKET`
- `AWS_REGION`
- `PROVIDER_ENCRYPTION_KEY`
- `JWT_SECRET`
- `DEFAULT_ADMIN_EMAIL`
- `DEFAULT_ADMIN_PASSWORD`

::: danger PROVIDER_ENCRYPTION_KEY must be stable
`PROVIDER_ENCRYPTION_KEY` must be a 64-character hex string. **Do not change it after providers have been created** unless you are also re-encrypting the stored provider credentials — existing provider API keys are encrypted with this value, and changing it later can make saved credentials unreadable.

If you previously ran an older version with a longer key value, the app may have been using only the first 64 hex characters. Keep that same effective 64-character value when upgrading.
:::

Generate an encryption key with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

## 5. Run Database Migrations

For a brand new local development database, run:

```bash
npx prisma migrate dev
```

If the database already exists and you only want to apply committed migrations safely, run:

```bash
npm run db:migrate   # same as npx prisma migrate deploy
```

Use `migrate deploy` when pulling new changes into an existing environment. `migrate dev` is intended for development workflows that create or reconcile migrations and may prompt for a reset when the database history has drifted.

## 6. Start the App

```bash
npm run dev
```

The app runs at `http://localhost:3000`.

## NPM Scripts

| Script | Purpose |
| :--- | :--- |
| `npm run dev` | Start the development server |
| `npm run build` | Build the frontend, the TV-mode bundle and the server |
| `npm run build:tv` | Rebuild only the TV-mode bundle served at `/tv` |
| `npm run start` | Run the production server from the built output |
| `npm run lint` | Run TypeScript type checking |
| `npm run i18n:check` | Compare translation completeness across locales |
| `npm test` | Run the unit and provider contract tests |
| `npm run test:integration` / `test:e2e` | Run the database or browser tests (see [Testing](#testing)) |
| `npm run db:migrate` | Apply committed Prisma migrations (`prisma migrate deploy`) |
| `npm run mcp:inspect` | Launch the MCP inspector against `http://localhost:3000/mcp` |
| `npm run docs:install` | Install the documentation site's dependencies |
| `npm run docs:dev` | Serve this documentation site locally with live reload |
| `npm run docs:check` | Check built links, anchors, UI guide coverage and reference catalogs |
| `npm run docs:build` / `docs:preview` | Build the documentation site and preview the build |

## Testing

The test configuration uses mock providers and dedicated test data. Check the configured target host, port, database and bucket names before running integration or browser tests. Providers in the tests point at a local mock (`tests/support/mock-provider.mjs`), every connection to a host other than this machine is blocked, and the database and storage are throwaway test containers.

| Command | What it runs | Needs |
| :--- | :--- | :--- |
| `npm test` | Unit and provider contract tests (Vitest) | Nothing |
| `npm run test:integration` | The real app against Postgres and an S3 server: authorization across users, generation through the queue, the assistant, sign-in, storage, and migrations | Test services |
| `npm run test:e2e` | Browser tests (Playwright): sign-in, every main page on desktop and phone widths, accessibility, creating a library and a project, generating, and the assistant | Test services, `npx playwright install chromium` once |
| `npm run test:coverage` | Unit and integration tests with a coverage report in `coverage/` | Test services |
| `npm run test:all` | Lint, then all three suites | Test services |

The test services run from `docker-compose.test.yml`: Postgres on port 5433 and an S3 test server (adobe/s3mock) on port 9002, with their data discarded on shutdown. They never mount `./data`.

```bash
npm run test:services:up
```

```bash
npm run test:services:down
```

The tests use the database names `remix_studio_test` and `remix_studio_e2e`, and the buckets `remix-studio-test` and `remix-studio-e2e`; settings come from `tests/test.env`, never from `.env`. They refuse to run against any database whose name does not end in `_test` or `_e2e`. GitHub Actions runs all suites on every pull request (`.github/workflows/test.yml`).

## Next Steps

- Deploying to a server? See [Docker Deployment](/guide/docker-deployment).
- Need every environment variable explained? See the [Configuration Reference](/guide/configuration).
