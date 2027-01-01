# Troubleshooting

Start with the symptom. Record the Studio version, page, action, time, relevant status and exact error. Before repeating a request, check whether the original job, export or post already succeeded.

## Sign-in and setup

| Symptom | First check | Recovery |
| --- | --- | --- |
| Invite rejected | Expiry and remaining uses | Have an admin check [Invites and account status](/operations/administration#give-someone-access). Existing accounts should sign in |
| Passkey unavailable | Hostname, secure origin and relying party | Use a registered alternative and check [passkey setup](/guide/account-and-security#passkeys) before removing anything |
| Feature or menu missing | Version, role, project type and overflow menu | Compare the [release notes](/whats-new#_2-11-0-—-run-models-on-your-own-machines). Try [settings search](/guide/studio-navigation#search-and-commands) |
| Previews fail off the host | Can the client reach the public storage address? | Check [storage endpoints](/concepts/storage#internal-and-public-endpoints). Refresh expired links before changing credentials |

## Drafts and generation

- **No model appears.** Clear the picker search. Check the project output type and [enable a model](/concepts/providers#why-is-my-model-missing). For a local machine check the exact [Runner version and status](/integrations/runner-jobs#waiting-for-a-runner).
- **Unexpected number of drafts.** Check disabled steps, tag filters and quantity. Compare [combination and shuffle behavior](/concepts/workflows#combination-mode). Editing a library affects future drafts.
- **A job stays pending.** For [Runner](#remix-runner), check the exact model and worker status first. For hosted providers, compare occupied slots to the provider limit in [Queue Monitor](/concepts/queue#queue-monitor). A remote task may still be processing. Check the provider's task before resubmitting a request that may be billed twice.
- **A job failed.** Check its saved provider and settings. Fix credentials or quota before retrying. If the model changed, make a fresh draft. For ComfyUI see [download retries](/concepts/queue#comfyui-projects).
- **An agent cannot find a resource.** Check the account, tool picker and [resource visibility](/concepts/assistant#hiding-libraries-projects-and-campaigns). Auto mode cannot grant access.
- **Storage limit reached.** Inspect estimated usage and [cleanup choices](/operations/administration#resolve-a-storage-warning). Stop before removing originals unless you have verified an independent copy.

## Remix Runner

Start in **Connected apps → Runners**. Open the machine's model count and compare the exact version with the draft. Check the original **Queue** row before pressing play again.

| Symptom | First check and recovery |
| --- | --- |
| No Runners tab or no Runner in Add provider | Check [Studio 2.11.0 or later](/operations/upgrading#_2-11-0). [Authorize the machine](/integrations/remix-runner) to create the provider automatically. |
| Server address rejected or unreachable | Check the [HTTPS origin](/integrations/remix-runner#choose-the-server-address) from the worker. Remove any page path. Localhost on a second machine points to that machine. |
| **No model is ready** | Check the download, active version and [hardware requirements](/integrations/runner#what-you-need). Run `remix-runner doctor`. Verify the [model count](/integrations/runner-jobs#no-model-is-ready) even when the machine says **Idle**. |
| Model visible but job waiting | A listing can outlast a connection. Check **Last seen**, the exact version and all LoRAs on a single worker. [Distinguish unavailable from busy](/integrations/runner-jobs#waiting-for-a-runner). |
| Worker stopped accepting work | Read the machine's status. [Renew expired access](/integrations/remix-runner#when-access-ends) or fix the reported failure before choosing **Resume**. |
| Uploaded but no album result | Check **Done** and the error on the original job. Fix storage problems and [retry a failed save](/integrations/runner-jobs#waiting-for-a-runner) before submitting a new render. |

## Import, delivery and publication

- **Upload returns 413.** Check request limits at the proxy and the application. A [project bundle](/concepts/exports#importing) uploads as one body. An [Open API upload](/integrations/open-api#uploading-files) has its own rules.
- **ZIP failed or cannot be imported.** Read the full [export error](/concepts/exports#failure-and-recovery). Check the named file and quota. A results ZIP lacks the project manifest. For a missing drive item check [drive visibility](/concepts/exports#from-a-connected-drive).
- **Drive or store transfer appears stuck.** Check release history, transferred bytes and the destination. Reconnect an expired account. Verify any existing product or upload before retrying.
- **Scheduled post did not publish everywhere.** Inspect each [channel execution](/concepts/campaigns#tracking-activity), campaign status and media preparation. Wait for pending retries. If the error says the post may already be live, check the account first. Once sending has finished, repeating Send Now can duplicate successful posts.

If you need to [report an issue](https://github.com/ShinChven/remix-studio/issues), include the smallest reproducible example, expected result and actual status. Redact emails, private prompts, files, signed URLs, cookies, authorization links and credentials. Do not attach an environment file or database dump.
