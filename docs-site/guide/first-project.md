# Create your first project

Make four postcard drafts from just four lines of text. Review the prompts, then run **one** image job. You can stop after step 3 without making a generation request. The screenshots use example data and an illustrative album image. Open a screenshot to see the controls at full size.

Already signed in? Start below. Otherwise ask your host for an [invitation](/guide/account-and-security#registration-and-invites), [set up a server](/guide/docker-deployment) or [run the app locally](/guide/local-development).

## 1. Pick a way to make the image

Use an **Image** project for either path. You can do this in the web editor without setting up the Assistant.

- **Hosted model.** Open **Providers**. Use a connection with an enabled image model, or [add a provider](/concepts/providers#connect-a-provider) with image generation credentials. You can use this path without a GPU.
- **Your own machine or Colab.** With Studio 2.11.0 or later, [choose a machine](/integrations/runner#what-you-need) and [authorize Runner](/integrations/remix-runner). Check the [active image model](/integrations/runner-jobs#get-a-model-into-the-picker), then return here. Studio adds the provider for you.

Already have a ComfyUI graph or want to use a Civitai checkpoint? [Compare project types](/integrations/runner#runner-comfyui-or-civitai) before continuing.

## 2. Make two text libraries

In **Libraries**, create a **Text** library named **Subjects**. Open its **Import / Export** screen, use list format and paste these two lines, including the dashes.

```text
- A lighthouse at dusk
- A sailboat at dawn
```

Check that the preview shows two entries, then import once. Repeat in a second **Text** library named **Styles**.

```text
- Paper collage
- Ink drawing
```

Each library should contain two items. Import appends entries. If you see four items in one library, remove the duplicate entries before continuing.

## 3. Compose four drafts

1. Choose **Projects → New Project → Image**. Name it **Coastal postcards** and choose **Start Project**.
2. Expand the settings bar below the workflow. Open **Select Model** and check the provider as well as the model. For **Remix Runner**, match the version on your machine. Choose a square size if offered. The available controls depend on the model.

   [![Select Model shows the provider, search field and three image models with one selected](/first-project/model.png)](/first-project/model.png)

3. Use **+ (Add step) → Library** twice. Pick **Subjects** first and **Styles** second. Leave both steps enabled, with no tag filter. On a phone, return to the workflow after each picker closes.
4. Turn **Shuffle** off. Set **Job Quantity** to **4** using the number field or the displayed maximum. Choose **Add to drafts** once. Open **Drafts**.

[![Subjects and Styles each contribute two items. The four draft rows have separate Run Job controls.](/first-project/draft.png)](/first-project/draft.png)

**You can stop here.** Studio checks your [storage allowance](/concepts/storage#storage-analysis-and-limits) and saves the drafts. No generation request has gone out. Check the saved model and settings on a row. If you change the project model, add fresh drafts for the new choice.

Each draft joins one subject and one style, separated by a blank line. The list may display the prompt on one line.

| Subject | Style |
| --- | --- |
| A lighthouse at dusk | Paper collage |
| A lighthouse at dusk | Ink drawing |
| A sailboat at dawn | Paper collage |
| A sailboat at dawn | Ink drawing |

If the count differs, inspect both steps with **Browse and filter**. Check that each has two eligible items. A quantity above four repeats combinations. Shuffle samples may repeat even below four. If a prompt exceeds the [model limit](/concepts/workflows#draft-composition-and-filenames), cancel and shorten the input before accepting truncation.

## 4. Run one job

::: warning Before pressing play
Check the provider on the draft. A hosted provider receives the prompt and references and may charge per generation. With Runner, any matching machine authorized on your account can receive them, including a connected Colab runtime. **Start all 4** submits the entire set.
:::

Choose **Run Job** (the play icon) on the lighthouse and paper collage row. Three drafts remain. Follow the submitted job in **Queue**. If you use Runner, [expand the queue row for the log](/integrations/runner-jobs#follow-one-image). A fast job may already be in **Done**. That tab holds the job record. Open **Album** for the saved image.

[![One selected lighthouse in Album, three remaining drafts, and one completed job. The bar below acts on the selection.](/first-project/album.png)](/first-project/album.png)

If a job fails, read its error before retrying. For an empty model list, missing storage or a job that stays pending, use [Troubleshooting](/operations/troubleshooting).

## 5. Keep the result

Clear the selection, open the image card's menu and choose **Open Original**. Save the file from the browser. You can stop here with one image and three drafts.

- **Compare styles.** Run the lighthouse and ink drawing draft when you're ready to submit a second job.
- **Try a variation.** Choose **Reuse Workflow** on the result and review the replacement before confirming. Change one step, set **Job Quantity** to **1** and add a new draft. The earlier image stays in the album.

Next, [organize the album](/concepts/albums), [export an archive](/concepts/exports) or [prepare campaign drafts](/concepts/campaigns#prepare-two-posts-without-publishing). For other project types, try the [text, video and audio examples](/concepts/supported-workflows#try-a-workflow).
