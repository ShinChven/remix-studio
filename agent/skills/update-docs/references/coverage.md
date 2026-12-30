# Where to verify a task

Read paths from the repository root. Start with `src/v2/App.tsx`, `src/v2/pages/` and the relevant components. Resolve labels in `src/v2/locales/en.ts` and `src/locales/en/`. Search the action in `src/api.ts`, then follow the route into the implementation. Use targeted tests in `tests/{contracts,unit,integration,e2e}` as examples. Test doubles can simulate unsupported providers and hardware.

| Task | Check | Revisit in docs-site |
| --- | --- | --- |
| First run and navigation | Home, shell/CommandSearch, theme preferences, ProjectFormDialog, RunDock | Home, guide/first-project, studio-navigation, both install paths |
| Provider or model | src/types.ts, providerMeta, ProviderProfile, generators, chat-provider-factory, services/auto-tag/settings | providers, models, supported-workflows, assistant, albums, queue |
| Library to album | src/lib/remixEngine.ts, services/draft-jobs, ProjectViewer, project/AlbumTab, workflow and result dialogs | libraries, workflows, projects, albums, comfyui, civitai, ultra-hdr, exports, storage, trash |
| Assistant action | Composer, ToolsPicker, AssistantSettings, assistant-repository, assistant-runner, tool-groups, agent-access | assistant, mcp, mcp-http-client, open-api, connected-apps, affected resource guides |
| External client | server/mcp/tool-definitions plus helper modules, tool-confirmation, server/open-api, auth and routes/oauth | scope tables, JSON examples, upload expiry, API errors and revocation |
| Runner | server/runners, components/runners, tests/integration/runners.test.ts, matching Runner README if available | remix-runner, runner-jobs, providers, queue, account, admin, upgrades |
| Distribution | campaigns, posts, exports, releases and import handlers, workers and tests | campaigns, each affected channel, exports, selling-exports, storage, recovery |
| Hosting and roles | example env files, package scripts, Docker templates, admin pages, Prisma migration filenames, auth and storage guards | configuration, admin, account, setup, upgrade, backup, troubleshooting |

For a broad audit inventory the other surfaces too. Check browser extension, mobile share, PWA and TV entry points outside the normal signed-in router. Search all docs for old labels, paths, numbers, permission claims and example code. Trace links from README and the app before relocating a section.

## Worked review example

A change adds “Remove originals” to image albums. A note saying it frees space gives the reader no basis for pressing the button. Check the AlbumTab scope, preview response, skipped reasons, confirmation and the export path. In the album guide explain how to tell whether the action covers two checked rows or every search result, how to verify a saved copy and what file survives. Link from Trash, Storage, HDR and Exports. Try the reader test “If I empty Trash tomorrow, can I still download my full-resolution file?” Then check the case where an export is running.

For a model change ask two separate questions. Can the project select it with a fresh provider record? Can the assistant or tagger use that same record? Trace defaults, activation and credential requirements separately. A name match in a table can't answer either question.

## Page ownership

Each module in `src/v2/pages` needs a primary reader guide. For a new route, add the task to the guide before registering the module here. Include additional surfaces from the table above. For a redirect, document the current destination and any important compatibility behavior. The checker compares this inventory to the filesystem and the built site.

| Guide under docs-site | Page modules without .tsx | Reader test |
| --- | --- | --- |
| guide/account-and-security | Account AccountTwoFactorSetup Login | How do I get back in with another sign-in method? |
| guide/studio-navigation | Home | Can I reach the right settings or creation command? |
| operations/administration | AdminExportOrphans AdminInvites AdminUsers | Whose access or data changes? |
| concepts/assistant | AssistantPage AssistantSettings ChatHistory | Which tools and permissions carry into the next conversation? |
| concepts/campaigns | CampaignBatchActions CampaignBatchCreate CampaignChannels CampaignDetail CampaignForm CampaignHistory CampaignPostDetail Campaigns PostForm ScheduledPosts | What is still a draft and what has gone live on each channel? |
| integrations/connected-apps | ConnectedApps | Which credential can I revoke without disconnecting another client? |
| concepts/exports | ExportWatermark Exports ProjectImport ReleaseHistory Releases | Can I reconstruct the project or just download the results? |
| integrations/chrome-extension | ExtensionImport | Which destination receives the selection? |
| concepts/libraries | Libraries LibraryCleanup LibraryEditor LibraryForm LibraryImportExport PromptEditor | What happens to existing references when I edit or delete this? |
| integrations/tv-and-devices | LinkTv | Which albums can this device read? |
| concepts/projects | ProjectAssets ProjectNotes ProjectOrphans ProjectViewer Projects | What moves or survives when I organize work? |
| concepts/providers | ProviderCustomModels ProviderForm ProviderProfile Providers | Why is a saved connection missing from the picker? |
| concepts/queue | QueueMonitor | Can I retry without submitting another paid generation? |
| concepts/albums | QuickWatermark | Does this change the original or create an archive? |
| concepts/selling-exports | SellExport | Will I change a live product? |
| integrations/mobile-share | SharePage | What can I do if the sender supplies an empty file? |
| concepts/trash | Trash | What can I restore and what still counts toward storage? |
| concepts/ultra-hdr | UltraHdrStudio | Which version is on screen and which version will I export? |
