# Run a job on your own machine

::: info Requires 2.11.0 or later
Earlier versions do not have the Runners tab or the automatic provider.
:::

Use Remix Runner when Studio should send a job to one of your computers. For a graph you manage in ComfyUI, use a [ComfyUI project](/concepts/comfyui) instead. Runner makes outbound connections and receives the prompt and input files for the jobs it takes.

## Get a model into the picker

1. Check the [Runner's model list](https://github.com/ShinChven/remix-runner/blob/main/docs/models.md). It shows every version with the memory, graphics card and download it needs. [Choose a model](#choose-a-model) for the result you want: each one is installed on its own, so an image model won't give you a video model.
2. Deploy a variant compatible with your machine. For example, on an Apple Silicon Mac with the MLX installation and sufficient memory and disk, run `remix-runner models deploy minimax-h3-image@int8`. The download is about 49 GB. Check `remix-runner models list` and activate the model if needed.
3. [Authorize a runner](/integrations/remix-runner), then run `remix-runner start`. Under **Connected apps → Runners**, check **Access until**, last seen and the status. **Idle** means connected and free. **No model is ready** means there is still no model to take the job.
4. Expand the model details. Check sizes, ratios and reference limits. Studio creates **Remix Runner** with your first runner. It uses the machine credentials, so it does not appear in the add-provider form. Several machines offering the same model version share the options they all support.

## Choose a model

| Model | Makes | Pictures it takes | State |
| --- | --- | --- | --- |
| MiniMax H3 Image | Images | Reference images | The Mac int8 version is the tested one. Mac bf16 and NVIDIA, including Colab, are experimental. |
| Qwen Image 2.1 | Images, 1K or 2K | Up to 10 reference images | Experimental. Only the Mac Turbo version has been run, at 1K. **Turbo** needs 8 steps in place of 40, so start with it. |
| SeedVR2 3B upscaler | One image, [2 or 4 times larger, or up to 4K](#enlarge-an-image) | Exactly one image, no prompt | Experimental, Mac only. Needs a Studio newer than 2.11.0. |
| MiniMax H3 Video | Videos with sound, 1 to 15 seconds | Up to 9 reference images, or a start and end frame in the versions named **Start/End Frame** | Experimental. The NVIDIA versions have not been run on a real graphics card. |
| LTX-2.5 Video | Videos with sound, 1 to 20 seconds | A start frame, an end frame, both or none. No reference images. | Experimental. Only the Mac int4 version has been run, on small clips. |

For images with your own [LoRA](#add-a-lora), install Qwen Image 2.1: `remix-runner models deploy qwen-image-2.1@turbo-int8` downloads about 18 GB on a Mac.

For a video, check that the model fits your machine before you download tens of gigabytes: the [Runner's model list](https://github.com/ShinChven/remix-runner/blob/main/docs/models.md) shows what each version needs. For example, on a Mac with 48 GB of memory or more, `remix-runner models deploy ltx-2.5-video@int4` downloads about 26 GB. Restart the runner afterwards.

In a **video** project, choose **Remix Runner** and the model, and begin with a short clip at 360p. The longest clip a Mac can make gets shorter as the picture gets larger. A clip over that limit fails with a message that names the longest length that works. Close other large apps first: on a Mac, LTX-2.5 does not check whether a clip fits in memory.

To open or close a video on your own picture, see [Start and end frames](/integrations/remix-runner#start-and-end-frames). To give it a style, a character or an object, see [LoRAs](#add-a-lora).

## Enlarge an image

::: info On main after 2.11.0
Remix Studio 2.11.0 does not know upscalers: it lists one like any other model and asks for a prompt. Update Studio first, then install the model on a Remix Runner that has it.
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
4. Add one image step, or a library of images to enlarge each of them. Text steps are ignored.
5. Choose **Add to drafts**, then **Run Job**. The album item keeps the shape of the source, and its details show the new width and height.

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
2. Save a Civitai token once with `remix-runner civitai login`. You make the token in your Civitai account settings.
3. Add the LoRA with the link of its Civitai page. It asks which main model the LoRA is for, and shows the size before it downloads:

   ```bash
   remix-runner loras add https://civitai.com/models/2895989
   ```

   A `.safetensors` file you already have works in place of the link. A running runner reports the new LoRA by itself.
4. In an **image** or **video** project, to match the model, choose **Remix Runner** and the model. Open the workflow's add menu, the one that adds text, images and libraries, and choose **LoRA**.
5. In the new step, choose the LoRA and set its **Strength**. If it shows **Trigger words**, select them to copy them, and paste them into your prompt.
6. Choose **Add to drafts**. A draft's details list its LoRAs, and so do those of the finished image or video.

Several LoRAs in **one step** make one job each, which is good for comparing. **Add another strength** compares one LoRA with itself. LoRAs in **separate steps** all apply to the same job, up to the model's limit of 4.

| What you see | What to do |
| --- | --- |
| The menu has no **LoRA** | The model takes none, or the runner is too old. Choose one of the models above, or update the runner. |
| "No runner has a LoRA for this model yet" | Add one on the runner's machine with the command in the step. |
| "No runner has “…” for …" | The LoRA was made for another model, or its runner is offline. No jobs are made until you remove it, turn the step off or choose a model that has it. |
| **Partial** | Some of its layers do not fit this version of the model and are left out. The effect can be weaker. |
| A queued job waits although a runner is online | Only a runner that has the job's LoRA takes it. If none comes online in time, the job fails and names the LoRA. |

These LoRAs are separate from the ones in [Civitai projects](/concepts/civitai), which run on Civitai's servers.

## Follow one image

In an image project choose **Remix Runner** and the matching model version. Set a supported size, add a text step such as `A lighthouse at dusk, paper collage`, choose quantity one and **Add to drafts**. Review the references before pressing **Run Job**. Any eligible runner on your account can take the job.

Watch **Queue** and the runner's status. Downloading inputs, encoding references, generation and uploading can take different amounts of time. Check **Runner log** for the job, then **Done** and **Album** for the image. Inspect the runner name, seed when supplied and actual image dimensions. An upload can finish before Studio has saved the album item.

## Waiting for a runner

| What you see | What to check |
| --- | --- |
| In queue, matching runner Working | Wait for a slot. Time behind other jobs on a compatible busy machine does not consume the no-runner timeout. |
| Waiting for a runner that supports this model | Check the exact version, active model and connection. **Connected apps → Runners → Give up after** sets the account wait limit, initially two hours. A job fails if the absence continues past that limit. |
| Offline during generation | A lost lease can return the task to the queue. Check the existing job after reconnection before creating another. |
| Paused after failures | Inspect the last error. Three consecutive failed jobs can pause the runner. Check the machine with `remix-runner doctor`, correct the issue and choose **Resume**. |
| Access expired or Update needed | [Renew access](/integrations/remix-runner#when-access-ends) or install a compatible version. An administrator must address a disabled runner. |
| Generation finished but saving failed | Check storage and retry the existing failed job. When the completed result is retained, Studio can save it without rendering it again. |

Pause to stop new assignments. Rotating the secret invalidates the old one immediately and sends the current job back to the queue. Removing access leaves files on the machine. Check the [Runner's files and settings](https://github.com/ShinChven/remix-runner/blob/main/docs/configuration.md) for the reference cache and model files. Administrators can review [server-wide limits](/operations/administration#runner-limits).
