## Overview

- Read what's in ./design folder for specific job.
- all delete actions should have confirmation, use customized AlertDialog instead of Window.confirm.
- the app listens to port 3000.
- `./agent` folder provide knowledge for agents to understand the system.

## I18n Maintenance
- Use `npm run i18n:check` or `npx tsx scripts/compare-i18n.ts` to check for missing translation keys across all locales.
- **When to use**: After adding new features, changing UI text, or adding new keys under `src/locales/en/`.
- **Workflow**:
  1. Add new keys to the relevant chunk in `src/locales/en/`.
  2. Run the comparison script.
  3. Fill in the missing keys in the matching chunk under other locale directories (`fr/`, `ja/`, `ko/`, `zh-CN/`, `zh-TW/`).

## Database Migrations
- **ALWAYS PREPARE FOR MIGRATION**: When modifying `schema.prisma` or adding database fields, you must always provide or generate the corresponding Prisma migration files to ensure online instances and production environments can migrate successfully smoothly.
- **NEVER USE `npx prisma db push`**: ABSOLUTELY PROHIBITED. Using `db push` will mess up the local migration history and cause `migrate deploy` to fail in development. Always generate standard migrations and execute them via `migrate dev` (or manually resolve). IF YOU USE `db push` AGAIN, THE USER WILL BLOW UP THE DATA CENTER. DO NOT FORGET THIS.

## UX

- Ban Window.confirm. should use common component to better UX.

## Pre-Commit & Pre-Push Verification
- Git hooks in `.githooks/` automatically run `npm run lint` (`tsc --noEmit` + V2 UI checks) and `npm run i18n:check` on `pre-commit`, and additionally `npm test` on `pre-push`.
- Always run `npm run check` before committing or opening a pull request.
- **NEVER use `--no-verify`** to bypass Git hooks. Fix the lint, UI rule, i18n, or test failure locally instead.

## Documentation

For documentation work, releases and user-visible changes, follow [the shared update-docs skill](agent/skills/update-docs/SKILL.md) and [repository instructions](AGENTS.md).
