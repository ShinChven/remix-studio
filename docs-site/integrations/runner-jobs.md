# Run a job on your own machine

::: info On main after 2.10.0
The Runner tab and automatic provider require a Studio build that includes Runner support. A pinned 2.10.0 installation does not have them.
:::

Use Remix Runner when Studio should send a job to one of your computers. For a graph you manage in ComfyUI, use a [ComfyUI project](/concepts/comfyui) instead. Runner makes outbound connections and receives the prompt and input files for the jobs it takes.

## Get a model into the picker

1. Check the [Runner installation and hardware guide](https://github.com/ShinChven/remix-runner#readme). The companion currently offers MiniMax H3 Image. The Mac int8 build is the tested path. Mac bf16 and NVIDIA including Colab are experimental. Studio can accept video-capable runners, but installing this image model won't give you a video model.
2. Deploy a variant compatible with your machine. For example, on an Apple Silicon Mac with the MLX installation and sufficient memory and disk, run `remix-runner models deploy minimax-h3-image@int8`. The download is about 49 GB. Check `remix-runner models list` and activate the model if needed.
3. [Authorize a runner](/integrations/remix-runner), then run `remix-runner start`. Under **Connected apps → Runners**, check **Access until**, last seen and the status. **Idle** means connected and free. **No model is ready** means there is still no model to take the job.
4. Expand the model details. Check sizes, ratios and reference limits. Studio creates **Remix Runner** with your first runner. It uses the machine credentials, so it does not appear in the add-provider form. Several machines offering the same model version share the options they all support.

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

Pause to stop new assignments. Rotating the secret invalidates the old one immediately and sends the current job back to the queue. Removing access leaves files on the machine. Check the [Runner README](https://github.com/ShinChven/remix-runner#files-and-settings) for the reference cache and model files. Administrators can review [server-wide limits](/operations/administration#runner-limits).
