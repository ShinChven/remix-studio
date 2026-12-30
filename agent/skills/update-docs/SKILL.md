---
name: update-docs
description: Write, audit or refresh the Remix Studio VitePress docs. Use for docs-site work, release documentation, and product changes that affect user tasks, defaults, compatibility, permissions, integrations or operations.
---

# Document a Remix Studio task

Success means a reader can finish the task from the guide, recognize success, and make an informed choice before a charge, disclosure or irreversible change. A feature name in What's New, a summary card or an API table alone does not meet that standard.

## Establish what changed

1. Define the reader, their starting state and what they want to see at the end. For a feature, inspect its diff including uncommitted changes. For a release, compare the preceding release tag to the intended release tree. For a broad audit, also walk existing routes, tabs, menus, roles and empty states. Long-standing omissions won't show up in a recent diff.
2. Check the target tag with Git. Compare it with the working tree, package version and release headings. Label behavior ahead of the release wherever someone could try it. Never assume main is already in a pinned image.
3. Trace each action from the rendered control and English label through the API handler, validation and persistence to the worker or downstream consumer and relevant tests. Use [the source map](references/coverage.md). Check whether the code is reachable and which account or device owns the setting. Treat old plans, comments and release summaries as clues. Resolve conflicting evidence or state the specific uncertainty.
4. Track coverage in working notes, one row per user-visible change or missing task. Include the task and version, evidence, primary article, related pages, reader test and status. For a site audit include unchanged areas and why they are adequate. Keep the notes out of published pages.

## Write the reader's path

- Start at a real entry point with the role, prerequisites and smallest usable input. Use exact UI labels, including overflow menus and phone differences where they matter. Carry one concrete example through the whole task. Give the expected screen, file, count or status after each consequential action.
- Explain the choices that change the outcome. Cover defaults, units and limits, selection vs matching vs all, disabled controls, permission scope, persistence across sessions and the effect on existing work where relevant. Give alternatives a reader can choose between.
- Put cost, data sent elsewhere, irreversible loss and public side effects **before** the action. Explain cancel, retry, duplicate risk, restoration limits and the safest point to stop. Include at least one likely failure with its symptom, how to distinguish causes, and a recovery check.
- Use a short tutorial for a first success, a task guide for repeated work, a reference for exact options and a troubleshooting entry for symptoms. Keep each detailed rule in one canonical place. Link to it from the action, adjacent features and reference tables. Use searchable terms from the UI. Screenshots complement text. Use fixtures and alt text, and never expose credentials or personal material.
- Trace the same feature across relevant project, Assistant, MCP, REST, admin and integration surfaces. Avoid promising parity. Check the README, home actions, sidebar, What's New, upgrade notes, configuration, backup and related pages for affected claims. Keep old paths and anchors when moving content. During a release, promote only the changes that actually shipped.

## Prove coverage

1. Walk the example as the specified reader. Try an empty, unsupported or failed state as well as the happy path. Check the expected outcome against source or a safe fixture. Don't run services, touch databases, submit paid jobs, send posts or deploy as a side effect of documenting them. Respect the user's authorization rules for any live work.
2. From the repo root with docs dependencies installed, run `npm run docs:build && npm run docs:check`, then `DOCS_BASE=/remix-studio/ npm run docs:build && npm run docs:check`. Investigate diagnostics. The checker covers static links and selected catalogs, never the meaning of prose. Review changed pages at phone and desktop widths, including search and the old links when feasible.
3. Reconcile the coverage rows. A reader should be able to answer “Where is it?”, “Why can't I see it?”, “What changes?”, “How do I know it worked?” and “What if it fails?” from the linked guides. Report the tasks covered, evidence checked, tests run and any remaining gaps. Keep release, commit and deployment decisions separate from writing.
