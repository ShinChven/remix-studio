# Run a job on your own machine

::: info Requires 2.11.0 or later
Earlier versions do not have the Runners tab or the automatic provider. New to Runner? Start with the [overview](/integrations/runner).
:::

## Get a model into the picker

1. [Install an image model](/integrations/runner#get-started) and [authorize the machine](/integrations/remix-runner). On a Mac, run `remix-runner start` and leave the terminal open. On Linux, use `uv run --no-sync remix-runner start` in the repository. On Colab, keep the cell running.
2. In **Connected apps → Runners**, find the machine. If it is offline, check **Last seen** or **Never connected**. For a time-limited grant, check **Access until**. **Idle** means connected and free. Also check the **model count**.
3. Select the model count to expand the list. Match the exact version, such as `minimax-h3-image@int8` on Apple Silicon or `minimax-h3-image@int8-cuda` on NVIDIA. Check sizes, aspect ratios, reference limits and available LoRAs.
4. Your first registered machine adds **Remix Runner** automatically. In an **Image** project, open **Select Model** and look for that provider. Video models appear in **Video** projects.

Here the example machine **Studio Mac** is idle and offers one image model. Open the screenshot for a larger view.

[![Studio Mac is Idle with one expanded model, minimax-h3-image@int8, offering 2K and 4K and up to 16 reference files](/runner/ready.png)](/runner/ready.png)

### No model is ready

[![The same example machine shows Idle and No model is ready together, with no model count](/runner/waiting.png)](/runner/waiting.png)

The machine can be online while its first model downloads. Wait for the model count. If you started without a download or a ready model, the program may exit with “No model version is ready”. Check `remix-runner models list` and `remix-runner doctor`, correct any file or hardware errors, then start the worker if it stopped. A running worker checks for model and LoRA changes before its next request for work. If you updated the program or installed extra dependencies, restart it first. Let current work finish and recheck the expanded list.

## Follow one image

**Already following [Coastal postcards](/guide/first-project)?** Continue with [the two libraries](/guide/first-project#_2-make-two-text-libraries). Once you run the lighthouse draft, skip to step 3 below to check the result.

For a quick test without libraries, choose **Projects → New Project → Image**, name it **Lighthouse test** and choose **Start Project**.

1. Expand the settings bar and select **Remix Runner** and the image model above. For MiniMax H3 Image try **1:1** and **2K**. Add a text step with `A lighthouse at dusk, paper collage`. Set **Job Quantity** to **1** and choose **Add to drafts**.
2. Open **Drafts** and check the provider, version and references. Any matching machine on your account can receive those inputs. Colab uses paid compute. When ready, choose **Run Job** on just that row.
3. In **Queue**, expand the row. **Runner log** appears when the worker has sent log lines. A job may move from **Reading the prompt** to **Generating**, **Decoding** and **Uploading**. Keep the worker online. If the row disappears, check **Done**.
4. Open **Album** and use the image card's menu → **Details**. Check the image dimensions and **Made on a runner**. For example, a square H3 2K image might show **2048 × 2048**, Runner **Studio Mac** and Seed **42871**. The name and seed are illustrative. The seed appears only when supplied.

**Uploading** means Studio still has work to do. A saved image you can open in **Album** confirms success. Choose **Open Original** to keep a copy. If the job stalls, [check its state](#waiting-for-a-runner) before starting another.

## Choose a model

| Model | Makes | Pictures it takes | State |
| --- | --- | --- | --- |
| MiniMax H3 Image | Images | Up to 16 reference images | Start with int8 on Apple Silicon. Mac bf16 and NVIDIA, including Colab, are experimental. |
| Qwen Image 2.1 | Images, 1K or 2K | Up to 10 reference images | Experimental. Only the Mac Turbo version has been run, at 1K. **Turbo** needs 8 steps in place of 40, so start with it. |
| SeedVR2 3B upscaler | One image, [2 or 4 times larger, or up to 4K](#enlarge-an-image) | Exactly one image, no prompt | Experimental, Mac only. Requires a Studio build after 2.11.0. |
| MiniMax H3 Video | Videos with sound, 1 to 15 seconds | Up to 9 reference images, or a start and end frame in the versions named **Start/End Frame** | Experimental. The NVIDIA versions have not been run on a real graphics card. |
| LTX-2.5 Video | Videos with sound, 1 to 20 seconds | A start frame, an end frame, both or none. No reference images. | Experimental. Only the Mac int4 version has been run, on small clips. |

For images with your own [LoRA](#add-a-lora), install Qwen Image 2.1: `remix-runner models deploy qwen-image-2.1@turbo-int8` downloads about 18 GB on a Mac.

For a video, check that the model fits your machine before you download tens of gigabytes: the [Runner's model list](https://github.com/ShinChven/remix-runner/blob/main/docs/models.md) shows what each version needs. For example, on a Mac with 48 GB of memory or more, `remix-runner models deploy ltx-2.5-video@int4` downloads about 26 GB. Check the expanded model list when the worker next asks for work.

In a **video** project, choose **Remix Runner** and the model, and begin with a short clip at 360p. The longest clip a Mac can make gets shorter as the picture gets larger. A clip over that limit fails with a message that names the longest length that works. Close other large apps first: on a Mac, LTX-2.5 does not check whether a clip fits in memory.

For Mac video setup, including ffmpeg, see [H3 Video](https://github.com/ShinChven/remix-runner/blob/main/docs/h3-video.md) or [LTX-2.5](https://github.com/ShinChven/remix-runner/blob/main/docs/ltx-video.md). To give a clip a style, character or object, see [LoRAs](#add-a-lora).

## Start and end frames

A **reference** guides the look of a scene. A **frame** tells the model where the clip should begin or end. Use two pictures of the same lighthouse, one at dusk and one with the light on.

1. Choose a [compatible experimental version](https://github.com/ShinChven/remix-runner/blob/main/docs/models.md). On Apple Silicon with at least 48 GB, deploy `minimax-h3-video@flash-frames-int8` or `ltx-2.5-video@int4`. For example, use `remix-runner models deploy minimax-h3-video@flash-frames-int8`. Wait for the version in **Connected apps → Runners**.
2. In a **Video** project choose **Remix Runner** and **MiniMax H3 Video Flash Start/End Frame** or **LTX-2.5 Video**. Try a short 360p clip. Add two image steps in order. The first picture opens the clip and the second closes it. With one image, the default is the start. For an ending only, set **Use a single image as** to **End frame**.
3. Add the prompt `The lighthouse beam slowly comes on as the sky darkens. Keep the camera still.` Set quantity to one and review the draft. Check the image order and remove any extra images, video or audio. These frame models take at most two pictures.
4. If you can share both images with the eligible machines, run the draft and play the saved clip in **Album**. Pictures with a different aspect ratio are center-cropped. A sudden cut may mean the pictures are too different for the duration. Try closer views or a longer clip.

H3 Video versions without **Start/End Frame** can use up to nine reference images without fixing the opening shot. LTX-2.5 accepts frames and does not use general reference images.

## Enlarge an image

::: info On main after 2.11.0
Studio 2.11.0 treats an upscaler like a regular image model and asks for a prompt. Use a Studio build with upscaling support and a Runner that includes [SeedVR2](https://github.com/ShinChven/remix-runner/blob/main/docs/seedvr2.md).
:::

An upscaler makes one image larger and adds fine detail. The detail is invented to look right, so keep your original where accuracy matters, and check small text in the result. It runs on your own machine, so no provider charges for it.

1. On a Mac with Apple Silicon and 32 GB of memory or more, install the extra libraries in the runner's folder, then the model, about 7.3 GB. Restart the runner afterwards:

   ```bash
   uv tool install --python 3.12 --editable '.[mlx,upscale]'
   ```

   ```bash
   remix-runner models deploy seedvr2-3b@fp16
   ```

2. In an **image** project, choose **Remix Runner** and **SeedVR2 3B upscaler**. The settings show **Scale** in place of an aspect ratio and quality.
3. Choose the **Scale**:
   - **4x** or **2x** multiplies the width and height. The result can have at most 16.8 megapixels, so a 1024 × 1024 image fits at 4x, and one of 2048 × 2048 at 2x.
   - **4K** fills those 16.8 megapixels in the shape of your image: 4096 × 4096 for a square, 5462 × 3072 for 16:9. The model usually runs twice for it, which adds more detail and takes longer. On an M1 Max, a small square image took about 4 minutes.
4. Add one image step and set **Job Quantity** to **1**. For a batch, use one image library, turn **Shuffle** off and set the quantity to the number of eligible images. Text steps are ignored.
5. Choose **Add to drafts**, check the source image and scale, then choose **Run Job** on one row. The album item keeps the shape of the source, and its details show the new width and height.

For pictures already in an album, choose **Remix** on one or on several, then pick the upscaler as the model. The dialog drops the prompt and shows the size a single image comes out at.

| What you see | What to do |
| --- | --- |
| "… enlarges one image per job" | No drafts were made. Leave exactly one image step or image library on, and turn off video and audio steps. |
| The job fails with "too large to enlarge 4x" | Choose the scale the message names, or start from a smaller image. |
| **4K** fails with "already about 4K or larger" or "too small for 4K" | The first image needs no enlarging. For the second, choose **4x**. |
| The upscaler asks for a prompt | This Studio is 2.11.0 or older. Update it. |

## Add a LoRA

::: info Experimental
This needs Remix Studio 2.11.0 or later and a Remix Runner that has the `loras` command. So far only LTX-2.5 and Qwen Image 2.1 Turbo have been used with a LoRA, both on a Mac.
:::

A LoRA is a small file that adds a style, a character or an object to a model. It is stored on the runner's machine, and Remix Studio shows the ones your runners have.

1. On the runner's machine, install a model that takes LoRAs. The Flash versions do not. On a Mac these do:
   - Images: `remix-runner models deploy qwen-image-2.1@turbo-int8`
   - Videos from reference images: `remix-runner models deploy minimax-h3-video@int4`
   - Videos with a start and end frame: `remix-runner models deploy minimax-h3-video@frames-int4`
   - Videos with LTX-2.5: `remix-runner models deploy ltx-2.5-video@int4`

   The [Runner's model list](https://github.com/ShinChven/remix-runner/blob/main/docs/models.md) has the download sizes and the NVIDIA versions.
2. For a download from Civitai, save a token once with `remix-runner civitai login`. For a local file you can skip login. By default the local lookup sends the file's SHA-256 fingerprint to Civitai for metadata. Use `--no-lookup` to skip it.
3. Add the LoRA from its page, for example `remix-runner loras add https://civitai.com/models/2895989`. Choose the matching base model and check the download size. For your own compatible Qwen file, try `remix-runner loras add my-style.safetensors --for qwen-image-2.1 --no-lookup`. Check the [Runner LoRA guide](https://github.com/ShinChven/remix-runner/blob/main/docs/loras.md) for supported bases.
4. Select the compatible **Remix Runner** model in an **Image** or **Video** project. Choose **Add step → LoRA**.
5. In the new step, choose the LoRA and set its **Strength**. If it shows **Trigger words**, select them to copy them, and paste them into your prompt.
6. Choose **Add to drafts**. A draft's details list its LoRAs, and so do those of the finished image or video.

Use **Add another strength** to compare two strengths in one step. Use separate steps to apply different LoRAs together, up to the advertised limit (currently four). [Work out the draft count](/concepts/workflows#compare-or-combine-runner-loras) before adding them.

| What you see | What to do |
| --- | --- |
| The menu has no **LoRA** | The model takes none, or the runner is too old. Choose one of the models above, or update the runner. |
| "No runner has a LoRA for this model yet" | Add one on the runner's machine with the command in the step. |
| "No runner has “…” for …" | No machine lists that LoRA for the selected model. Before adding drafts, install the LoRA on a compatible machine, disable the step or choose a model that offers it. |
| **Partial** | Some of its layers do not fit this version of the model and are left out. The effect can be weaker. |
| A queued job waits although a runner is online | One machine must have the exact version and all requested LoRAs together. If none comes online in time, the job fails and names the LoRA. |

These LoRAs are separate from the ones in [Civitai projects](/concepts/civitai), which run on Civitai's servers.

## Cancel a job

::: info On main after 2.11.0
Studio 2.11.0 has no **Cancel job**. There, deleting the job also stops the runner, but removes the job.
:::

You can stop a job while it waits for a runner or while a runner works on it.

1. Open the project's **Queue**, point at the row and choose **Cancel job** (the stop icon). For several jobs, select them and choose **Cancel jobs**. For the job a machine is working on now, you can also use **Connected apps → Runners**, next to the project's name.
2. Confirm with **Cancel job**. Progress made so far is lost.
3. The job moves to **Drafts** with its prompt and settings. Run it again from there, or delete it.

The runner program stops at its next check-in, normally within about 20 seconds, and then takes the next job. A machine that is offline finds out when it reconnects, and its late result is refused. A cancelled job does not count toward **Paused after failures**.

If the message says **Nothing was cancelled: the work had already finished**, the result had already reached Studio. Look for it in **Album**. The button is missing on failed jobs, which have nothing to stop, and on jobs of other providers.

To keep a machine from taking the next job, [pause it](/integrations/remix-runner#take-access-away) first.

## Waiting for a runner

The picker shows the models each machine last reported. A model can stay visible after a machine goes offline. Open **Connected apps → Runners** and compare the exact version on the draft with the versions and LoRAs on each machine.

| What you see | What to check |
| --- | --- |
| **In queue**, matching runner **Working** | Wait for a slot. Time behind other work on a compatible busy machine does not consume the absence timeout. |
| **Waiting for a runner that supports this model** | Bring a matching machine online. Check the [wait limit](#give-up-after). A Mac `int8` job cannot move to `int8-cuda`. To switch versions, make a new draft and check the original queue row before starting it. |
| **Offline** during generation | Restore the connection and check the existing job. A lost assignment can return to the queue or resume. [See how Studio reassigns work](/concepts/queue#remix-runner). |
| **Paused after failures** | Three different failed jobs in a row can pause the machine. Inspect its last error, run `remix-runner doctor`, fix the cause and choose **Resume**. |
| **Access expired** or **Update needed** | [Renew access](/integrations/remix-runner#when-access-ends) or install a compatible client. Ask an administrator about **Disabled by the administrator**. |
| Generation finished but saving failed | Check [storage](/concepts/storage#storage-analysis-and-limits), fix the issue and retry the existing failed job. Studio can reuse a retained completed upload. If the upload is unavailable, a retry may render the job again. |

### Give up after

In **Connected apps → Runners → Waiting for a runner**, choose **Give up after** to change the wait limit for your account. The default is two hours. The choices range from 15 minutes to 24 hours. If no compatible machine appears within that time, the job fails. Check for a matching worker before retrying. This setting does not limit the duration of generation.

To stop new work or retire a machine, [review the effects of Pause, rotation and removal](/integrations/remix-runner#take-access-away). Administrators can review [server-wide limits](/operations/administration#runner-limits).
