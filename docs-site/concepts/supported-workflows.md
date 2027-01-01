# Supported Workflows

Remix Studio does not hard-code a single input-to-output pipeline. A project chooses an **output type**, a model profile declares accepted contexts and output options, and the workflow supplies the compatible text/media inputs.

## Output Types

| Project type | Produces | Typical workflow inputs |
| :--- | :--- | :--- |
| **Text** | Text | Text prompts plus image/video/audio context when supported by the selected multimodal model |
| **Image** | Images | Text, reference images, and provider-specific media context |
| **Video** | Video | Text, source/reference images, video, or audio when the selected video model supports them |
| **Audio** | Speech or music | Text; reference images only for audio models that explicitly declare image support |
| **ComfyUI Workflow** | Images or video | Whatever inputs your API-format ComfyUI workflow exposes: numbers, toggles, seeds, text, and image/video/audio files, each fixed, typed, imported or drawn from a library |
| **Civitai** | Images or video | Checkpoint and LoRA items, prompt and negative-prompt text, and a source image for image-to-image; for video, a start frame and, on Wan 2.7 and 3.0, an end frame |

This capability-based model covers common workflows such as text-to-text, image analysis, text-to-image, image-to-image, text/image-to-video, video transformation, audio-conditioned video, text-to-speech, text-to-music, and image-conditioned music.

## Try a workflow

Start in **Projects → New Project**. Choose the output first, expand the bar below the workflow and select an enabled model. Set quantity to one and review **Drafts**. Running a job sends the inputs to your provider and may incur charges. Use material you can share. For a first image, follow [Coastal postcards](/guide/first-project).

### Describe a picture as text

Choose **Text** and a text model that accepts images. Set the system prompt to “Write one sentence describing only what is visible.” Add the picture and a text step asking “What is in the foreground?” Check that the draft has both a prompt and an image reference. After running, open **Texts**. To compare two responses, select both results and use the comparison action. If the image input is unavailable, select a vision-capable text model.

### Animate a reference

Choose **Video** and a model that supports an image input. Add one image and “Keep the camera fixed while the clouds move.” Select an offered duration, resolution and aspect ratio. Set sound only when the model offers it. Check the reference and duration before starting. Watch **Queue** while the provider processes it and play the saved video in **Album**. A reference is not necessarily a first frame. To control the opening and closing shots, try [two lighthouse frames with Runner](/integrations/runner-jobs#start-and-end-frames) or check the [Civitai engine table](/concepts/civitai#civitai-video).

### Give two speakers different voices

Choose **Audio** and a speech model that exposes two speakers. Select multi-speaker mode, name the speakers **Guide** and **Visitor**, and pick a different voice for each. Add one text step.

```text
Guide: The light comes on at dusk.
Visitor: Can we see it from the harbor?
```

Choose an offered audio format. Listen in **Audios** and check that the names match the script if turns sound wrong. A single-voice catalog model may instead offer a choice between reading your text and responding to it. Choose read for a prepared script.

### Choose music output

With an audio project, pick a music profile to reveal its music controls. Choose instrumental for a piece without vocals, or the lyrics option when the model supports it. Enter an original description, pick an available format and review the draft. Listen in **Audios**. If you see a voice picker, check that you selected a music model. Audio projects don't offer direct video or audio steps. Reference images require explicit support.

## How Availability Is Decided

A workflow is usable only when all three layers agree:

1. **Project type** selects the text, image, video, or audio execution path.
2. **Provider family** must implement that output generator.
3. **Model profile** must advertise the required input contexts and options.

ComfyUI and Civitai projects are the exceptions: a ComfyUI project's capabilities are those of its own workflow graph, and a Civitai project's those of the checkpoint or video engine it uses (see [Projects & Albums](/concepts/projects#project-types)).

The project editor uses the selected model profile to show settings such as supported aspect ratios, qualities, backgrounds, durations, resolutions, sound modes, audio formats, prompt limits, and reference-image support.

::: warning
A provider appearing in Remix Studio does not mean every model from that provider supports every workflow. Custom aliases inherit the capabilities of their base profile, so verify the upstream model and proxy behavior.
:::

## Context Behavior

Workflow text is joined into the request prompt. Image, video, and audio steps become separate context arrays and are passed only through generators that implement those inputs.

Audio projects intentionally hide direct video/audio workflow inputs. They are driven by text, with optional reference images only when the selected audio model allows them. Audio output configuration distinguishes speech/TTS settings from music settings.

For the bundled provider/model matrix, see [Model Profiles](/concepts/models). For the exact generation settings stored with a job, see [Projects & Albums](/concepts/projects).
