# Workflows & Combinations

A **workflow** is the ordered recipe used to compose generation drafts. It contains direct text/media steps and references to reusable [libraries](/concepts/libraries). The workflow is resolved into drafts first; only the drafts you start consume provider calls.

## Workflow Inputs

Workflow steps can be:

- **Direct text** — fixed text added to every generated prompt.
- **Direct image, video, or audio** — a fixed media context added to every generated draft, when the project/model accepts that modality.
- **Library reference** — one eligible item is chosen from a text, image, video, or audio library.

Direct steps contribute one fixed choice. A library step contributes all of its non-empty, tag-matching items. Disabled steps are skipped entirely without being deleted. An empty direct text step stops **Add to drafts** with a "missing info" error rather than drafting a blank part, and a workflow whose steps are all disabled drafts nothing.

[ComfyUI and Civitai projects](/concepts/projects#project-types) use the same steps with a few additions: a ComfyUI step is bound to one input of the workflow graph, and a Civitai workflow adds **Checkpoint** and **LoRA** steps whose options combine like library items, plus text steps that feed the negative prompt.

The same library can be referenced by more than one step. Each reference is an independent choice group with its own tag filter, so a library of 12 subjects added twice yields 12 × 12 combinations and, in shuffle mode, two independently drawn items per draft.

Text choices are joined in workflow order with a blank line between them. Media choices are collected into the corresponding image, video, and audio context arrays. This means workflow order is significant for composed text even though a library's own items are sorted only for browsing.

## Filtering a Library Step

A library step can select tags and choose an **OR** or **AND** match mode:

- **OR** includes items containing at least one selected tag.
- **AND** includes only items containing every selected tag.
- No selected tags means every non-empty item is eligible.

The match mode is saved with the step, so an **AND** filter survives a reload and applies when the server builds the drafts. If filtering leaves a library step with no eligible items, that step contributes no choice. Use the library preview from the workflow to check the effective item set before creating drafts.

## Combination Mode

With shuffle disabled, the engine calculates the Cartesian product of all contributing choice groups.

> 3 subjects × 4 styles × 2 reference images = **24 possible combinations**.

The **Job Quantity** field controls how many drafts are actually created. The total shown beside it is the number of possible combinations, and the total can be copied into the quantity field for a complete sweep.

Combination order is deterministic. If the requested quantity exceeds the number of unique combinations, the engine cycles from the beginning and creates repeated combinations with new job IDs and filename suffixes. Set the quantity to the displayed total or less when you require unique drafts.

## Compare or combine Runner LoRAs

A LoRA changes the look of an image or video. [Install a compatible LoRA](/integrations/runner-jobs#add-a-lora) on a Runner, then try this in [Coastal postcards](/guide/first-project) with **Qwen Image 2.1 Turbo** (experimental). Keep two subjects, two styles and **Shuffle** off.

| Workflow | What goes into each draft | Job Quantity for one full set |
| --- | --- | --- |
| No LoRA | Subject and style | 2 × 2 = 4 |
| One **LoRA** step, **Add another strength**, try 0.5 and 1 | One of the two strengths | 2 × 2 × 2 = 8 |
| Two **LoRA** steps, each with one distinct LoRA | Both LoRAs together | 2 × 2 × 1 × 1 = 4 |

Check the displayed total and set **Job Quantity** to match. Choose **Add to drafts** once. Expand two new rows to compare strengths before running any. If you pick the same LoRA in two steps, the later strength wins.

Studio checks that each LoRA is offered when drafting. Your machines can each offer a different LoRA. To run a draft that uses both, [one machine must have both](/integrations/runner-jobs#waiting-for-a-runner) for that exact model version.

## Shuffle Mode

With shuffle enabled, the engine creates exactly the requested number of samples. For every sample it:

1. Keeps every non-empty direct step.
2. Picks one random eligible item independently from each library step.
3. Picks one option per enabled Runner LoRA step with choices and composes the resulting prompt, media and LoRAs.

Sampling is with replacement, so the same combination can appear more than once. Shuffle is useful for exploration or when a full Cartesian product is too large; it is not a guarantee of unique or evenly distributed combinations.

| Mode | Draft selection | Best for |
| :--- | :--- | :--- |
| Combination | Deterministic sequence through the Cartesian product | Exhaustive or reproducible coverage |
| Shuffle | Independent random pick per library step for each draft | Fast exploration and bounded sample sizes |

## Draft Composition and Filenames

**Add to drafts** asks the server to build the drafts: it picks the combinations from the workflow's item IDs and tag filters, reads only the picked items' content, and saves up to 10,000 drafts in one transaction. The browser never downloads the libraries, and MCP's `draft_jobs` uses the same builder. A storage estimate is checked before the drafts are saved.

Creating drafts stores the resolved values, not only a pointer to the workflow:

- Composed prompt text.
- Image, video, and audio context arrays.
- Provider and model selection.
- Output options such as aspect ratio, quality, format, duration, resolution, or sound.
- A workflow snapshot for later inspection and reuse.
- The tags of the library items that were picked, which the results start with in the album. Tags are trimmed and de-duplicated regardless of case, keeping the first spelling.

Output options are resolved against the selected model when a job is sent, so a value the model does not offer — a pixel size carried over from another provider's model, say — is replaced by the closest one it does offer, keeping the picture's shape.

Library item titles and tags become filename parts. The project filename prefix is prepended when configured, and a short unique suffix prevents collisions.

If a model declares a prompt limit, Remix Studio checks the composed drafts. When one or more exceed that limit, you can cancel or allow the app to truncate affected prompts before they are saved.

## Drafts, Queue, and Completed Results

The project separates preparation from execution:

1. **Drafts** — review the prompt, contexts, model, and output settings. Start one, selected drafts, or all drafts.
2. **Queue** — pending, processing, and failed jobs appear here. Retry or remove jobs individually or in a selection.
3. **Done** — completed job records, including the configuration that produced each result.
4. **Album / Texts / Audios** — durable output items used for viewing, copying, exporting, or campaign media.

Starting a draft changes it into a pending server-side job. A storage estimate is checked again before this transition. See [Queue & Concurrency](/concepts/queue) for dispatch and recovery behavior.

## Editing Workflow Steps

The workflow editor supports:

- Reordering steps.
- Temporarily disabling a step.
- Changing the library used by an existing library step.
- Previewing a library and editing its tag filter.
- Dragging files into the workflow or pasting text/media with `Cmd+V` / `Ctrl+V`.
- Cropping or drawing on direct workflow images, with reset support.
- Saving direct inputs into compatible libraries.
- Importing the whole workflow and settings from a result in another project of the same type — see [Reusing Configuration](/concepts/projects#reusing-configuration).

Project updates replace the stored workflow with the submitted ordered list. The UI serializes rapid saves, and assistant/MCP callers must fetch the latest project immediately before replacing a workflow so that unchanged steps are deliberately carried forward.

## Edit a reference image

1. Add a direct image step and load a reference. Choose **Edit image** on the image. For a single album remix, open **Remix → Edit image** instead.
2. Crop to the area you want the model to see. Add an arrow or numbered step to point at a detail. Use text or a highlighter for instructions and the mosaic brush or box to obscure a region.
3. Select an annotation to move, resize or restyle it. Undo or redo individual changes. **Clear annotations** removes the marks. Reset if you want to start again from the loaded image.
4. Review the preview before saving. Saving renders the marks into the image used as the input. Keep a separate original if you need to edit it again. Check the updated step thumbnail and compose a fresh draft.

Treat marks as part of what the model will see. For a [single-image remix](/concepts/albums#remixing-album-images), the edited copy becomes the draft input and the original stays in the album. If you see an old image in a draft, inspect its snapshot and create a new draft from the updated workflow.

## Output Type and Model Compatibility

The project type determines the output processor: text, image, video, or audio. ComfyUI projects produce whatever their workflow outputs, images or video, and a Civitai project makes images or videos as chosen when it is created. Input support is then constrained by the selected model's declared capabilities. For example, an audio project accepts text and only offers reference images when that audio model declares image support.

The presence of an input control does not make every provider/model combination valid. Select the provider and model first, then use the options the project editor exposes for that model. See [Supported Workflows](/concepts/supported-workflows).

## Related

- [Libraries & Prompts](/concepts/libraries) — reusable choice groups and tag filters.
- [Projects & Albums](/concepts/projects) — project tabs, outputs, and reuse.
- [Queue & Concurrency](/concepts/queue) — how selected drafts execute.
