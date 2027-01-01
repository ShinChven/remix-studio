# Providers & Models

A **provider** is a user-owned connection to an AI service. It stores credentials, an optional API endpoint override, concurrency, and custom model aliases. Projects and jobs refer to the provider record by ID, so two accounts—or two connections to the same vendor—remain isolated.

## Connect a provider

**Using your own hardware?** Start in [Connected apps → Runners](/integrations/remix-runner) on Studio 2.11.0 or later. Your first registered machine creates the **Remix Runner** provider. Opening it from **Providers** takes you back to the machines. [Check the exact model version](/integrations/runner-jobs#get-a-model-into-the-picker) there.

For a hosted service, follow these steps.

1. Open **Providers**, add a provider and pick the service. Give the connection a recognizable name such as **Studio images**. This name appears in the model picker alongside the service.
2. Supply the key for that account. Kling AI also needs a secret. Azure Foundry needs its resource URL. A saved connection marked **Needs a key** can be configured later. **Ready** checks the required fields, it does not verify the vendor balance or access to every model.
3. Set **Parallel Tasks** conservatively and save. Open the provider profile, search by model name and enable the models you want available. Most built-in profiles start enabled. The two services below start with no enabled built-in models.
4. In a project, expand the model bar and open **Select Model**. The list opens at the model in use, and the search field stays in view as you scroll. Check that the connection and model appear for this output type. Draft one small example before submitting a paid request.

When editing, leave a stored key or secret blank to keep it. Enter a new value to replace it. Keep credentials out of screenshots, chat prompts and shared examples.

### Azure Foundry

#### Deployment ID and sync

Enter the Microsoft Foundry resource URL (for example `https://my-resource.services.ai.azure.com`) and its key. In the provider profile choose **Sync deployments**. Compare the matched rows with the deployments in that resource. You can also enable an individual profile and enter its **Deployment ID**. Use the deployment's actual name, such as `postcard-images`, even if the model has a different name.

If sync lists unmatched IDs, copy the right ID and assign it to the matching supported profile manually. **Edit deployment ID** corrects an existing mapping. An empty result can mean the endpoint points to a different resource. Sync discovers deployments already present in Foundry. It does not deploy a model.

### OpenRouter

In **Add adapted OpenRouter models**, search by keyword or vendor, inspect the live ID and choose **Add**. The main list shows the models you enabled. Refresh the live catalog if IDs look stale. Clear the filter and try a broader term if there are no matches. The picker offers the subset supported by Studio's adapter.

### Why is my model missing?

| Where | What to check |
| --- | --- |
| Project | Clear the search. Check output type, enabled profile and any required deployment ID. An image model won't appear in a text project. |
| Assistant | Check the [chat provider list](/concepts/models#_6-multi-agent-assistant-models), an enabled text model and **Assistant Settings → Providers**. |
| Auto-tagging | Check [vision eligibility](/concepts/albums#auto-tagging) and the selected text model in Account preferences. |
| MCP | Use `search_available_models` for the intended output and provider. A saved keyless connection still needs credentials to generate. |
| [Remix Runner](/integrations/runner) | From 2.11.0, the first runner supplies the provider automatically. Check [active models and matching versions](/integrations/runner-jobs). |

Turning off a profile affects future selections. For an existing draft with a bad model, fix the connection or create a fresh draft with a working choice. Check the saved job details before retrying.

## Provider Records

| Field | Purpose |
| :--- | :--- |
| Name | Human-readable label shown in selectors and queue monitoring |
| Type | Selects the generator implementation, such as Google AI, OpenAI, or Kling AI |
| API key | Primary credential, encrypted before database storage |
| API secret | Optional second credential used by providers such as Kling AI |
| API URL | Optional safe endpoint override for a compatible proxy |
| Parallel Tasks | Maximum generation jobs this provider record may run at once (its concurrency limit) |
| Custom models | Alias definitions merged with the bundled model profiles |

Credentials are entered and changed in the provider screens. They are decrypted only on the server when a job or assistant call needs them.

## Project Defaults and Job Snapshots

A project selects a default provider and model. Creating a draft copies that selection into the draft, and dispatch resolves any remaining project fallback values into the job row before calling the provider.

As a result:

- Changing the project provider does not rewrite existing drafts/jobs.
- Deleting a provider may leave old job history without a usable provider connection.
- Retrying requires the snapshotted provider/model still to be available and correctly configured.

Use **Reuse configuration** on a prior job when you want its settings to become the editable starting point for new work.

## Concurrency

For [Remix Runner](/concepts/queue#remix-runner), capacity comes from the connected machines. To run more jobs at once, connect another machine with the required models.

For hosted services, concurrency belongs to the provider record. Two separate OpenAI connections can therefore have different limits and independent queues. A remote async task keeps its slot while being polled.

Choose a conservative limit that matches vendor rate limits and your media-processing capacity. Increasing it can increase provider throttling, memory use, and simultaneous object-storage writes. See [Queue & Concurrency](/concepts/queue).

## Bundled Profiles and Custom Aliases

Bundled profiles describe:

- Provider model ID and display name.
- Output category.
- Supported aspect ratios, formats, qualities, backgrounds, durations, resolutions, or audio formats.
- Prompt limits and supported input contexts where applicable.
- Whether a model is eligible for assistant chat.
- A short explanation of what the model is for and what sets it apart — its tier, its inputs, its limits — shown under the model in the project settings and on each card in the model selector, whose search also matches it.

The option lists are enforced, not only displayed: the queue resolves a job's aspect ratio, quality and resolution against its model before sending it, and MCP tools reject a setting the model does not offer. See [Provider Resolution and Snapshots](/concepts/queue#provider-resolution-and-snapshots).

A custom alias is a variant of a base profile. Open the provider's custom models, choose a compatible base model, then give the variant a display name and the exact model ID your service expects. The display name appears in the picker. The ID is sent to the service. For example, a proxy might expose a compatible image model as `studio-image-v2`.

A variant inherits the base model's options and generator. Pick a base with matching inputs and sizes. A new ID cannot add a new protocol. Reopen the project picker to verify the variant and check the resolved settings in a draft. Before deleting a variant, identify projects that will need a replacement.

See [Model Profiles](/concepts/models) for the bundled matrix.

## Assistant Compatibility

The [assistant provider list](/concepts/models#_6-multi-agent-assistant-models) is narrower than the set of text generators. Select a working chat model in **Assistant Settings → Providers**.

Beginning in Remix Studio 2.0, bundled text profiles start at **Gemini 3.5**, **GPT-6**, and **Claude 5** (with **Gemini 3.8 TTS** replacing Gemini 2.5 TTS). Existing generation projects pinned to removed older profiles automatically fall back to the provider's current default text model, while assistant conversations prompt you to pick a current model.

See [Multi-Agent Assistant](/concepts/assistant) and [Model Profiles](/concepts/models).

## API URL Overrides and Proxies

An API URL override is intended for a service that is wire-compatible with the chosen provider type. Remix Studio constructs provider-specific paths and validates the override before use.

When configuring a proxy:

1. Choose the provider type whose request/response protocol the proxy implements.
2. Enter the proxy base URL, not an arbitrary per-model URL unless that provider screen says otherwise.
3. Add custom aliases for model IDs not in the bundled profiles.
4. Test a small job before increasing concurrency.

::: warning
Compatibility is more than accepting the same API key. Streaming, async task polling, media upload formats, response fields, and safety/error payloads must match the selected generator.
:::

URL validation rejects unsafe endpoint forms, including attempts to direct provider calls at private/internal network targets.

## Vertex AI video and speech

For the Veo 3.1 video profiles and Google Cloud text-to-speech, configure a
Vertex AI provider with its project and location in the API URL, for example
`https://us-central1-aiplatform.googleapis.com/v1/projects/PROJECT/locations/us-central1`.
For a model served at the global location, use the global host
`aiplatform.googleapis.com` and the path ending in `/locations/global`.

In the credential field, use either a Google Cloud OAuth access token or the
JSON credentials of a service account authorized to run inference on that project.
An access token expires, while service account credentials allow the adapter to
obtain fresh tokens. Use a separate provider record for workflows that use the
Gemini Developer API credential and endpoint.

## Vertex AI Nano Banana 3

Set the provider's API URL to
`https://aiplatform.googleapis.com/v1/projects/PROJECT/locations/global` and
enter a Google Cloud service account JSON credential or an OAuth access token
that can run inference in that project. Then select Nano Banana 3 in your image
project.

## Supported Families

The repository includes generation adapters and bundled profiles across Google AI, Vertex AI, OpenAI, Grok, Claude, Alibaba Cloud, Kimi, MiniMax, RunningHub, BytePlus, Kling AI, Black Forest Labs, Replicate, APIMart, Azure Foundry and OpenRouter. Supported modalities differ by family and model; consult [Model Profiles](/concepts/models) rather than assuming every family supports text, image, video, and audio.

A **Civitai** provider holds a Civitai API key and has no bundled models: it is used by [Civitai projects](/concepts/civitai), which choose their checkpoint and LoRAs from Civitai's catalog, or for video, one of Civitai's video engines. Its **Parallel Tasks** setting caps how many generations run on Civitai at once.

[ComfyUI projects](/concepts/comfyui) need no provider at all: the instance address and optional access password live on the project.

Providers whose text models can read images — Google AI, Vertex AI, OpenAI, Claude, Grok, MiniMax, APIMart, Azure Foundry and OpenRouter — can also be chosen for [auto-tagging](/concepts/albums#auto-tagging) under **Account → Preferences**. Deleting that provider turns auto-tagging off.

## Credential Encryption

Provider API credentials are encrypted at rest with `PROVIDER_ENCRYPTION_KEY`.

::: danger
Keep `PROVIDER_ENCRYPTION_KEY` stable. Changing it without re-encrypting existing records makes saved credentials unreadable. The effective key must be a 64-character hexadecimal value. Back it up separately from the database.
:::

The encryption key protects database contents, but anyone with both the database and deployment secret can decrypt provider credentials. Restrict environment configuration, database access, logs, and backups accordingly.
