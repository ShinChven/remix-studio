# ComfyUI Projects

A ComfyUI project runs a workflow on a ComfyUI instance you host — a local machine, a LAN box, or a rented GPU. It needs no provider: the instance address lives on the project, because rented instances get a new address every time they start. When the address changes, paste the new one into the project; jobs that are still waiting use it.

1. **Address** — enter the instance URL (for example `http://127.0.0.1:8188`) and press **Test**. Remix Studio connects from its server, so the address must be reachable from where the server runs, not only from your browser.
   - **Access password** (optional) — only for an instance protected by [ComfyUI-Login](https://github.com/liusida/ComfyUI-Login). Enter the password you log in with, or the API token it prints at startup (`For direct API calls, use token=$2b$…`, also the first line of `ComfyUI/login/PASSWORD`). With the password, Remix Studio logs in the way the browser does and logs in again when the session expires; the token is sent as a Bearer header. Leave it empty and no credentials are sent. The password is stored as typed and masked in the form; it is copied when a project is duplicated but left out of project bundles. Set the password in the browser first — Remix Studio won't create one on an instance that has none yet.
2. **Workflow** — in ComfyUI choose **Workflow → Export (API)** and upload or paste the exported JSON. A regular saved workflow (with `nodes` and `links`) is refused with a hint, because only the API format carries the values that are sent.
3. **Inputs** — every widget value in the workflow is listed by node.
   - **Numbers and toggles** are edited in place, starting from the workflow's value. Change one to override it; the reset button (or typing the workflow's value back) drops the override.
   - **Seeds** are random for every job by default, so a batch does not repeat the same image. Turn off the dice to pin a seed and type it.
   - **Text inputs**, such as a prompt, choose where their value comes from:
     - **Default** keeps the value from the workflow.
     - **Input** takes text you type.
     - **Remix** builds the value the way a regular project's workflow builds a prompt. It opens a list of workflow items — the same cards a regular project uses — starting from the input's current text. **Add text** and **Add library** add items; drag a card to reorder it, and disable, edit or delete it as in a regular workflow. The items are joined in order, separated by a blank line, and every library multiplies the variations: `a photo of` + a library of 3 subjects + a library of 4 styles gives the prompt 12. The regular workflow's rules apply: deleting an item asks first, an empty text item stops **Add to drafts** until it is filled or deleted, and a remix with every item disabled stops it too rather than fall back to the workflow's prompt. Deleting the last item leaves the remix open and empty; until an item is added, the input keeps the workflow's value. Leaving a remix of several items asks first, since its items are removed.
   - **File inputs**, for `Load Image`, video and audio loader nodes, choose:
     - **Default** keeps the file named in the workflow.
     - **Import** takes a file you upload. It is uploaded to ComfyUI's input folder when the job runs.
     - **Library** varies the input over a media library's items, with the same tag filters a regular workflow uses.

Mapped inputs combine like regular workflow steps: two libraries of 3 and 4 items make 12 combinations, whether they are remixed into one input or feed two different inputs, or a random pick per job with **Shuffle**. With nothing mapped, the workflow simply runs once per job.

Up to two jobs per project are queued or running in ComfyUI at a time — one generating, the next waiting — and a job stops counting once ComfyUI has finished it, so the next one starts while its result downloads and a slow link to the instance does not leave the GPU idle. A reference file ComfyUI already holds is not uploaded again. Each result is downloaded from ComfyUI and stored like any other generation; a download is only abandoned when no data arrives for a minute, and a job whose result cannot be fetched after three tries fails with the reason — retrying it downloads the finished result rather than generating it again. Choose **Image** (PNG, JPEG, WebP) or **Video** output — video files that are not mp4 are converted. A job's expanded view lists the values it sent, including the seed it rolled. When a prompt fails in ComfyUI, the job fails with ComfyUI's own error (for example the node that ran out of memory); when the instance restarted and forgot the prompt, retry the job after updating the address.

## Try one combination

Start with a graph that produces one image in ComfyUI. Keep the checkpoint fixed, bind one positive text input to a two-item text library, and leave the seed fixed so you can compare the prompts. Set the quantity to one and choose **Add to drafts**. Check the mapped input in Drafts before running it. Running sends the job and any imported files to that instance and can consume rented GPU time.

If the import mentions nodes and links, export again in API format. If **Test** fails, check the address from the Studio server's network, especially when Studio runs in a container. When a completed prompt fails during download, check [how retry uses the prompt ID](/concepts/queue#comfyui-projects) before starting a new job.

[Back to project types](/concepts/projects#project-types)
