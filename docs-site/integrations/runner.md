# Remix Runner

[Remix Runner](https://github.com/ShinChven/remix-runner) is a separate program that makes images and videos for Studio. Run it on a Mac with Apple Silicon, a Linux machine with an NVIDIA GPU or a Google Colab GPU. You choose what to run in Studio and open the finished file in the project's **Album**.

Studio **2.11.0 or later** is required for this connection. [Check your version](/operations/upgrading#_2-11-0) if **Connected apps → Runners** is missing. Already installed? [Authorize a machine](/integrations/remix-runner) or [follow one image](/integrations/runner-jobs#follow-one-image).

## How it works

<RunnerDiagram />

You can host Studio on a server without a GPU. The machine with the GPU initiates every connection. It asks for work, receives a matching job's prompt and references, then uploads the result. It needs a [reachable Studio address](/integrations/remix-runner#choose-the-server-address). You do not need to open a port on the Runner machine.

## Why use it

A large [combination sweep](/concepts/workflows#combination-mode) on your hardware uses time, disk space and electricity without a generation API fee per image. You can add more computers to [share the queue](/concepts/queue#remix-runner). Each needs its own credential and compatible model.

**Before using private inputs**, check which machines you authorized. Any matching one can take a job. Reference files can [remain cached](/concepts/storage#files-on-a-runner). On Colab, Google hosts the machine and paid compute units are consumed even while it waits for work. Optional chat and auto-tagging services have their own providers.

## Runner, ComfyUI or Civitai

Choose where to run before creating a project. For a hosted model or Runner, the project type describes the output. ComfyUI and Civitai have their own project types.

| What you want | Start in Studio | Where the job goes |
| --- | --- | --- |
| Use an existing model account without a GPU | [Providers](/concepts/providers#connect-a-provider) → choose a compatible Text, Image, Video or Audio project | The hosted service receives the inputs and may bill for generation |
| Run an open model on your hardware or Colab | **Connected apps → Runners**, then **Image** or **Video** → **Select Model** | A machine on your account with the required model version |
| Reuse a graph and custom nodes | **New Project → [ComfyUI Workflow](/concepts/comfyui)** | A ComfyUI instance Studio can reach, using your API-format graph |
| Choose a community checkpoint or video engine on Civitai | Connect a Civitai provider, then **New Project → [Civitai](/concepts/civitai)** | Civitai's generation service uses your account |

## What it can make

Try **MiniMax H3 Image** for a first postcard. Choose **Qwen Image 2.1** for image LoRAs. For video, decide whether a picture should guide the scene or be its first or last frame. [Compare model inputs and limits](/integrations/runner-jobs#choose-a-model).

On Studio builds **after 2.11.0**, an Apple Silicon Mac with SeedVR2 can also [enlarge an image](/integrations/runner-jobs#enlarge-an-image). This feature is experimental.

Studio lists the models your machines report. Most versions are experimental. For a first run on Apple Silicon, start with MiniMax H3 Image `int8`. Check the [current model list](https://github.com/ShinChven/remix-runner/blob/main/docs/models.md) for download sizes, hardware requirements and testing status.

## What you need

These requirements are for the **first image example**. Allow extra space for the installation and generated files.

| Machine | MiniMax H3 Image variant | Check before downloading |
| --- | --- | --- |
| [Apple Silicon Mac](https://github.com/ShinChven/remix-runner/blob/main/docs/setup-mac.md) | `int8` | At least 16 GB unified memory and a 49.3 GB download |
| [Linux x86-64 with NVIDIA](https://github.com/ShinChven/remix-runner/blob/main/docs/setup-linux.md) | `int8-cuda` | Compute capability 8.0 or newer, 24 GB GPU memory, 30 GB system RAM, about 60 GB free disk |
| [Google Colab](https://github.com/ShinChven/remix-runner/blob/main/docs/setup-colab.md) | `int8-cuda` | Paid compute, L4 or A100 with at least 24 GB GPU memory, high RAM (30 GB or more), about 60 GB free disk and a publicly reachable Studio HTTPS address |

An 8 GB NVIDIA card can qualify for some experimental H3 **video** versions. The image example above needs 24 GB. Check the requirements for the exact version you plan to install.

## Get started

**On Colab**, skip the terminal instructions and use the [generated notebook cell](/integrations/remix-runner#on-google-colab). It handles installation, download and startup.

**On a Mac or Linux computer**, install Git and [uv](https://docs.astral.sh/uv/), then open a terminal on the machine that will generate the image. If you already have the Runner repository, open that folder. Otherwise get a copy and enter it.

```bash
git clone https://github.com/ShinChven/remix-runner.git
cd remix-runner
```

Run only the block for your machine. The deploy command downloads the model and activates it.

### Apple Silicon Mac

```bash
uv tool install --python 3.12 --editable '.[mlx]'
remix-runner models deploy minimax-h3-image@int8
remix-runner models list
```

### Linux with NVIDIA

The **Your computer** dialog shows a Mac example. Use the CUDA version below on Linux. Keep using the `uv run --no-sync` prefix from the repository folder for subsequent Runner commands.

```bash
uv sync --extra cuda --no-dev
uv run --no-sync remix-runner models deploy minimax-h3-image@int8-cuda
uv run --no-sync remix-runner models list
```

### Check the installation

Find the exact version marked **active**. If a version is only deployed, see [Manage models](https://github.com/ShinChven/remix-runner/blob/main/docs/models.md#manage-models). Use `remix-runner doctor` to check the machine and model files. A connection check can fail until you register.

An optional [local test](https://github.com/ShinChven/remix-runner/blob/main/docs/run-local.md) uses the GPU and writes a file under `outputs/` by default. It bypasses Studio. To see the image in your album, [authorize the runner](/integrations/remix-runner) and [start a job in Studio](/integrations/runner-jobs#follow-one-image).
