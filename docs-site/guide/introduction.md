# What Is Remix Studio

Remix Studio is a self-hosted workspace for creating text, images, video and audio. Suppose you want a set of coastal postcards. Combine two subjects with two styles to make four drafts. Read the prompts, run one, and keep the picture alongside the recipe that made it.

**Studio** manages your project, queue and results. **Remix Runner** is an optional program that makes images and videos on a compatible computer or Colab GPU. You can use Studio with a hosted provider and leave Runner out entirely.

[Create your first project](/guide/first-project) · [Set up Studio](/guide/docker-deployment) · [Use your own GPU](/integrations/runner)

## The Core Workflow

A **library** stores choices you can use again. A **workflow** tells Studio how to combine them. For the postcards, put the Subjects library first and the Styles library second. Leave **Shuffle** off and set **Job Quantity** to four.

<PostcardExample />

**Add to drafts** saves each combination with its prompt, references, model and settings. You can inspect the drafts or leave them for later. **Run Job** starts the selected draft. That is when Studio queues it for generation.

| In your project | What happens when you run one draft |
| --- | --- |
| **Drafts** | Three unused combinations. You can still run any of them. |
| **Queue** | Watch progress here. A successful job moves to **Done**. If it fails, expand the row for the error. |
| **Done** | One completed job. Look here to check how it ran. |
| **Album** | One saved image. Open the original, reuse its workflow or export it. |

Text and audio projects keep their results in **Texts** and **Audios**. Removing a completed job record leaves the saved album item in place. See [projects and results](/concepts/projects#project-workspace-tabs).

## What Remix Studio Is For

Work in the [web editor](/guide/studio-navigation) to arrange inputs, inspect drafts and pick individual rows. For a larger set, [compare combinations with Shuffle](/guide/why-different#combination-engine). You can use the same libraries for more than one collection.

<div class="light-only">

![Remix Studio 2.0 screenshot (light mode)](/Screenshot-light.jpg)

</div>
<div class="dark-only">

![Remix Studio 2.0 screenshot (dark mode)](/Screenshot-dark.jpg)

</div>

The [Assistant](/concepts/assistant) can inspect the same project and propose edits. An external [MCP client](/integrations/mcp) can also use workspace tools. Both are optional. Check the selected chat provider and [approval settings](/concepts/assistant#confirmation-and-approval-modes) before sharing private material or allowing changes.

Once you have results, [organize the album](/concepts/albums), [export a ZIP](/concepts/exports) or [prepare posts without publishing](/concepts/campaigns#prepare-two-posts-without-publishing).

## Where to Go Next

- **I have an account.** Follow [Coastal postcards](/guide/first-project) and stop at four drafts if you want to review first.
- **I need a workspace.** Ask the host for an [invitation](/guide/account-and-security#registration-and-invites), [deploy Studio](/guide/docker-deployment) or [run it locally](/guide/local-development).
- **I have a GPU or a hosted account.** [Choose where to generate](/integrations/runner#runner-comfyui-or-civitai). The computer running Studio and the one making images can be separate.
- **I manage the server.** See [how the pieces fit together](/guide/architecture#how-the-pieces-fit-together) and [what to back up](/operations/backup-and-restore).
