# Remix Studio SQL audit

[Global performance report](performance.md) · [Per-statement measurements](results/all-statements.tsv) · [Approved scope](benchmark-plan.md)

**Baseline** · [667a59ed](https://github.com/ShinChven/remix-studio/tree/667a59ed5c8bb7dddb2128ed53f32e9b9b0e663a) · PostgreSQL 17 · Static review · Findings open

**First priorities** are to protect database reset and restore, make OAuth refresh single-use under concurrency, and ensure only one worker can publish a post. The media cleanup paths also need changes before they can reliably preserve referenced files. This section records the initial static review. The subsequent benchmark used isolated databases and synthetic data.

## Evidence and coverage

| Source | Coverage | Where to look |
|---|---:|---|
| 88 versioned files (87 with SQL) | 404 top-level statements, 1,989 physical lines, 1,353 nonblank lines excluding whole-line comments | [Statement ledger](migrations.tsv) has inclusive ranges, objects, three review columns and finding IDs. Nested commands stay with their enclosing block. |
| Other SQL file | 1 empty file | `prisma/migrations/sync_social_campaigns.sql` has zero bytes. |
| Application | 31 raw execution sites and 15 nested or reusable fragment calls | [SQL review](queries.md) and [source fingerprints](sources.tsv) |
| Test and maintenance | 3 executable test statements, 3 restore statements, one dump producer and one replay pipeline | [SQL review](queries.md) |
| Nonexecuting text | 3 expected migration diffs, 2 architecture examples, 3 campaign sketches | [SQL review](queries.md) |
| Prisma | 745 server and 207 test model calls, plus 26 transaction wrappers | [Source fingerprints](sources.tsv) records location, operation and top-level argument names. Wrappers can contain listed calls. |

The scope was the 1,044 tracked files at the baseline. Searches covered SQL keywords, shell invocations, query APIs, templates, tests, fixtures and documentation. An independent syntax tree pass identified Prisma operations. Ignored builds, dependency internals, local data, secrets, backups and SQL produced only at runtime were excluded. The ORM inventory counts source calls, not SQL statements. I examined their structure and followed the high-risk paths below. The later benchmark captured generated SQL for representative arguments. Authorization still requires caller-specific review.

[The April 25 repair](../../prisma/migrations/20260425120000_add_album_item_filename/migration.sql#L1) contains only comments. Its referenced column already appears in the [initial migration](../../prisma/migrations/20260406090442_init/migration.sql#L90).

**Offline validation.** Parsed all 404 statements with pglast 7.25 (PostgreSQL 17.7 grammar), including separate PL/pgSQL parsing of all 15 `DO` blocks. Checked that every non-comment migration line falls inside a statement. Tracked table, column, key and index changes in order, including renames. The resulting 54 tables have 695 columns, 79 foreign keys and 128 explicit indexes excluding primary keys. Scalar names, base types and declared model indexes matched the 53 Prisma models plus the implicit join table, subject to M4. Checked parent key uniqueness, nullable targets for SET NULL, and whether each child key leads an index. This assumes the expected branch of guarded DDL on a clean schema.

All 37 normalized application/test query shapes parsed, including both monitor groups, both HDR filter variants and the assembled 12-branch library query. Values were replaced with parameter markers and identifiers with representative names. Also parsed the three restore commands, three diff literals and two export examples. The campaign sketches are pseudocode. Parsing cannot establish binding types, actual schema, control flow, plans, contention, privileges or historical data quality. The parser results alone do not establish timing or incidents.

## High priority

### S1 · Test setup can force-drop the wrong database

[Target checks](../../tests/support/test-env.ts#L24) accept any database ending in `_test` or `_e2e` on a permitted host. [Recreation](../../tests/support/integration-global-setup.ts#L7) trusts the caller and force-disconnects clients before dropping that name. [Browser tests](../../tests/e2e/prepare.ts#L7) share it. A different project's test database passes the suffix test. The port is unrestricted. The installed `pg-connection-string` parser accepts host and port query parameters that take precedence over the URL authority checked here. The helper also uses the encoded pathname where the driver decodes it. These are configuration hazards, even with trusted test code.

**Fix and verify.** Enforce the exact project/test-mode name, dedicated role and approved host and port inside the destructive helper. Reject conflicting URL options and unexpected encodings. Check effective connection identity and ownership immediately before the operation and safely quote identifiers. Restrict the role's privileges. Use a mocked client to prove wrong project, wrong port, overridden host and direct helper calls issue zero destructive commands. Do this before running the integration suite.

### S2 · Restore can destroy the working copy and report false success

[Restore lines 41–102](../../docker/restore.sh#L41) manually split a URL, interpolate a database name into a SQL literal, and interpolate database and role names into quoted identifiers without escaping. A quote can break the statement. This is an operator-controlled input boundary. The script drops the target before validating the archive. The replay omits `ON_ERROR_STOP`, so SQL errors can be followed by a success message despite shell `pipefail`. Plain dumps execute code with restore privileges. [psql error handling](https://www.postgresql.org/docs/current/app-psql.html#APP-PSQL-VARIABLES) and [dump trust considerations](https://www.postgresql.org/docs/current/app-pgdump.html).

**Fix and verify.** Use one URL parser, preserve TLS options, verify the actual destination and owner, pass arguments as data and quote using the driver's literal/identifier APIs. Restore only trusted, verified archives into an isolated replacement first. Use `psql -X -v ON_ERROR_STOP=1` and validate schema and data before cutover. A damaged stream or invalid statement must leave the original intact. [Backup lines 37–62](../../docker/backup.sh#L37) also write directly to the final filename. Use restricted permissions, a temporary file and atomic promotion after validation.

### S3 · Concurrent OAuth refresh can leave a valid token outside the revocation chain

[Refresh grant](../../server/routes/oauth.ts#L806) reads the token before the transaction. [Lines 865–881](../../server/routes/oauth.ts#L865) create a successor and update the predecessor solely by ID. Two readers can both commit, with the second overwriting the first pointer. [Chain revocation](../../server/routes/oauth.ts#L768) then cannot reach one live successor. A concurrent explicit revocation can also be missed.

**Fix and verify.** Revalidate inside the transaction, consume a non-revoked, unexpired predecessor conditionally and roll back successor creation on zero matches. Serialize grace-window recovery with rotation. [Session rotation](../../server/auth/user-repository.ts#L367) already uses this pattern. Race two refreshes and a revoke, then assert that no live token is unreachable or survives family revocation.

### Q1 · Duplicate social publishing and incorrect terminal states

[Scheduled posts and pending executions](../../server/queue/post-manager.ts#L203) are selected with standalone locking reads. The locks end before processing. [Fan-out](../../server/queue/post-manager.ts#L135) locks again but never rechecks eligibility, so two serialized callers can both create executions. [Manual send](../../server/routes/posts.ts#L1225) exposes pending rows to the timer while executing them inline. [The publishing update](../../server/queue/post-manager.ts#L304) only checks ID. This overlap is possible in one process. [PostgreSQL row locks](https://www.postgresql.org/docs/current/explicit-locking.html#LOCKING-ROWS) and [implicit transactions](https://www.postgresql.org/docs/current/tutorial-transactions.html).

Two more state errors compound the problem. Inactive or empty campaigns update to failed and then throw inside the transaction, rolling back that change. The synchronous path [sets a final status](../../server/queue/post-manager.ts#L121) while [retries can still be pending](../../server/queue/post-manager.ts#L403). The asynchronous settler skips failed parents.

**Fix and verify.** Recheck status and due time under the post lock. Give each intended send an idempotency key unique per account and send, allowing intentional resends. Atomically transition due executions to publishing before external I/O. Both manual and timer workers must honor the same claim. Persist permanent failures before returning an error, settle only after retries finish and reconcile uncertain remote outcomes. Test simultaneous manual/timer sends, two workers, failed campaigns and retry-then-success. Expect one remote publish per intended account and a matching final state.

### Q2 · Media and generation workers lack exclusive ownership

[Post media](../../server/queue/media-processing-poller.ts#L32) selects one row, releases the lock, then updates by ID. Two processes can encode and overwrite the same object. A crash after the update can strand a processing row. Separately, [generation recovery](../../server/queue/queue-manager.ts#L1474) loads active jobs globally, resets processing jobs without a task ID, and uses process-local tracking. [Starting a generation](../../server/queue/queue-manager.ts#L833) writes through [an update with no expected status](../../server/db/project-repository.ts#L928). Overlapping instances can submit paid work twice. Deployment topology determines exposure.

**Fix and verify.** Claim eligible rows with one conditional write returning the work, require a live project for new generation, and recover only expired claims. Use deterministic ordering and a retry-safe external request ID. Test two workers and a restart during submission.

### Q3 · Export input and worker ownership can be lost

[Export startup](../../server/queue/export-manager.ts#L290) upserts a pending row twice. The [claim](../../server/db/project-repository.ts#L2046) can run between writes, see no items and [fail](../../server/queue/export-manager.ts#L599). The second save writes pending again even if work started. Insert the complete payload once. Test a poll at every save boundary.

The export, import and delivery claims themselves use atomic ordered updates. Their [heartbeats](../../server/db/project-repository.ts#L2067) and [later writes](../../server/db/project-repository.ts#L2149) do not require the current claim. After a timeout and reassignment, a paused worker can renew or finish its replacement's work. Import and delivery upserts can also recreate deleted rows. [Delivery saves](../../server/db/project-repository.ts#L2223) and [export progress](../../server/db/project-repository.ts#L1989) should be conditional updates on ID, processing status and a unique claim generation. Stop on zero rows. Test expired claim A, reassigned claim B, late heartbeat and completion from A, then deletion. Only B should ever advance the reassigned task.

### D1 · Permanent cleanup can remove files still in use

[Library purge](../../server/db/library-repository.ts#L532) reads candidates, deletes the records, then checks a subset of references. Its union misses result URLs, saved workflow steps and ComfyUI file inputs recognized by [jobFiles](../../server/utils/storage-ownership.ts#L73). It compares raw strings while other readers unwrap storage URLs. Conversely, arbitrary text can keep a key alive. [Restore](../../server/db/library-repository.ts#L498) locks libraries but reads trash without a lock and ignores the delete count. A restore can read first, a purge can delete and check, and the restore can then commit a dangling record. [The route](../../server/routes/trash.ts#L23) checks account prefixes, which limits the impact to the owner.

[Project merge](../../server/routes/projects.ts#L448) omits file-valued `comfyInputs` from the copy plan. [The Job rewrite](../../server/db/project-repository.ts#L1489) also omits them. [Source removal](../../server/routes/projects.ts#L2206) can delete an input still pointing into that folder. The plan compares IDs rather than file versions. A changed reference on an existing row can pass. There are also no moved-count assertions for notes and trash or affected-count checks on the three raw rewrites.

**Fix and verify.** Use a common canonical reference extractor across ownership, copy, rewrite and cleanup. Serialize trash transitions, check affected IDs and versions, and defer physical deletion to a retryable process that respects new references. Test a file referenced only by a saved step, a signed URL, a ComfyUI input, restore versus purge, and editing a reference during merge. Check the destination can read each surviving file.

### D2 · Album trash transitions are not atomic

[Move](../../server/db/project-repository.ts#L1677) and [restore](../../server/db/project-repository.ts#L1746) create the destination and delete the source in separate commits. A failure between them leaves both records. Restore can also lose HDR state or fail on retry. The mappings omit `batchId`, absent from `TrashItem`. [Empty trash](../../server/db/project-repository.ts#L1810) deletes all current rows after reading an earlier set. Newly trashed items can be removed without accounting for their files, and restored items can still be in the deletion list.

**Fix and verify.** Use one transaction per move with scoped row locks or a checked conditional delete returning exactly the moved records. Keep the batch link if restoration should preserve provenance. Derive cleanup only from committed removals. Inject failures after each write and overlap empty, restore and new trash operations. Require exactly one surviving logical state.

## Further security and correctness findings

| ID and priority | Evidence and effect | Remediation and regression check |
|---|---|---|
| S4 · Medium | [Campaign create/detail/update](../../server/routes/campaigns.ts#L383) and [post detail](../../server/routes/posts.ts#L864) include whole social accounts. The response spreads them, including token columns. [Normal writes encrypt them](../../server/routes/social.ts#L100). This exposes stored ciphertext to the authenticated account, with no demonstrated cross-user plaintext leak. | Select only public account fields on every nested path. Assert neither token property is present at any response depth. |
| S5 · Medium | [Authorization codes](../../server/routes/oauth.ts#L325) are stored and [looked up](../../server/routes/oauth.ts#L688) verbatim for a ten-minute validity window. The redemption update checks unused status atomically, but expiry is checked earlier. | Store a digest as for bearer tokens, include expiry in the consume predicate, and test replay and expiry while waiting. Preserve client and PKCE checks. |
| D3 · Medium | [Workflow save](../../server/db/project-repository.ts#L2805) checks ownership before the transaction. Its lock only filters by ID and ignores whether a live owned project matched. Inserts only carry the project ID. [Reference rewriting](../../server/db/project-repository.ts#L1155) reads then overwrites whole JSON documents or a workflow item by ID. A concurrent edit can be lost. A zero-row update still increments the returned count. | Lock a live owned project inside the transaction, require exactly one match, use version or previous-value predicates and check counts. Test soft deletion, job retry and workflow replacement between read and write. |
| D4 · Medium | [Bundle lookup](../../server/db/project-repository.ts#L1089) considers only the newest 50 completed exports before filtering by source type. A real bundle can disappear from [purge preview](../../server/services/album-raw-purge.ts#L186). [Raw purge cleanup](../../server/services/album-raw-purge.ts#L376) checks a narrower set of references than the account-wide rewrite. | Filter by bundle type before limiting, order by timestamp and ID, and apply D1 across the account. Test one bundle followed by 50 ordinary exports and a remaining reference in another project. |
| D5 · Medium | [Folder tag presence](../../server/media-share/catalog.ts#L248) relies on the left side of an AND to guard array length. Malformed scalar JSON can raise an error because predicate order is not guaranteed. The two tag counters count elements, so duplicate or non-string legacy elements distort counts. [Expression evaluation](https://www.postgresql.org/docs/current/sql-expressions.html#SYNTAX-EXPRESS-EVAL) | Use a CASE that supplies an empty array for other types, normalize tags on all writes and test null, scalar, duplicate and mixed arrays. Check SQL and ORM media filters agree on data URLs. |
| D6 · Low | [HDR accounting](../../server/db/project-repository.ts#L26) casts trash JSON directly to bigint. A malformed size can fail aggregate reads. [Numeric conversion](../../server/db/project-repository.ts#L2407) can lose precision above JavaScript's safe integer range. | Validate nonnegative integer sizes at ingestion and report malformed rows. Use bigint until a checked conversion. Test missing, invalid and shared keys and processing snapshots. |
| S6 · Low | [Cover lookup](../../server/db/project-repository.ts#L378) trusts its IDs. Current project, group and trash callers derive them from owned rows. [Device folder filtering](../../server/media-share/catalog.ts#L226) replaces the scope ID filter when given a single ID. The [current wrapper](../../server/media-share/catalog.ts#L297) checks membership first. Neither is a confirmed bypass. | Enforce owner and scope in the consuming query, including the lock in D3. Test mixed-owner IDs and an out-of-scope device call directly. |

## Migration compatibility

- **M1 · High for legacy upgrades.** [Invite expansion](../../prisma/migrations/20260411125000_expand_invite_codes/migration.sql#L1) adds a default capacity of one and an empty redemption table without migrating the previous `usedAt` and `usedByUserId` records. [Redemption](../../server/auth/user-repository.ts#L706) checks only the new count. Previously spent invitations can become usable again. Serializable isolation protects competing new uses, not missing history. Cascading user deletion can also reduce the count. Reconcile legacy usage including deleted users before enabling codes. Track irreversible consumption separately if capacity is lifetime-based. Test spent, unused, expired and deleted-user histories.
- **M2 · Medium on existing schemas.** [HDR foreign keys](../../prisma/migrations/20261213020000_add_ultra_hdr/migration.sql#L45) and [preset foreign key](../../prisma/migrations/20261213120000_add_ultra_hdr_presets/migration.sql#L24) search all of `pg_constraint` by name. The same name elsewhere can suppress creation. Twelve other blocks swallow duplicate-object errors. Guarded table/index creation does not verify the existing definition. Check the actual relation, schema, referenced columns and actions. Test another schema with colliding names and a preexisting incorrect constraint. [PostgreSQL constraint catalog](https://www.postgresql.org/docs/current/catalog-pg-constraint.html).
- **M3 · Medium for upgrades.** All eight data changes and three column drops are flagged in the ledger. Verify copy counts before losing the single Drive token column, match the exact legacy account when multiple connections exist, and check MEGA unlinking and library order loss against retention needs. The [payload migration](../../prisma/migrations/20261017180000_move_export_payload_out_of_data/migration.sql#L9) rewrites large JSON twice and requires object-shaped inputs. Stop old writers during incompatible upgrades. Validate active payload preservation, settled payload removal and representative legacy records, including ordinary libraries named Assistant Skills. [UPDATE join semantics](https://www.postgresql.org/docs/current/sql-update.html).
- **M4 · Low, contract differences.** [Known drift fixtures](../../tests/integration/migrations.test.ts#L11) allow a database default on `User.updatedAt` and a unique pair index instead of a primary key on the join table. Both join fields are non-null. Two assistant text arrays allow SQL null despite empty-array defaults. [The mapper](../../server/db/assistant-repository.ts#L454) falls back to empty lists, meaning all providers or no tools disabled. Check legacy nulls and enforce intended semantics. Retain the custom case-insensitive [project group unique index](../../prisma/migrations/20261220120000_add_project_groups/migration.sql#L20) when reconciling schema differences.

Use forward migrations for corrections. Do not rewrite applied history.

## Performance priorities

**P1 · Index maintenance.** Seven nonunique B-trees duplicate unique keys. Keep the unique indexes. Review the redundant Prisma declarations and database indexes together. Six foreign keys lack a leading child-side index, which can make parent deletion or update expensive. A composite index starting with a different column may help specific queries but does not give the same direct lookup. Measure before adding indexes. [PostgreSQL foreign keys](https://www.postgresql.org/docs/current/ddl-constraints.html#DDL-CONSTRAINTS-FK).

| Duplicate nonunique index | Child key to evaluate independently |
|---|---|
| `InviteCode_codeHash_idx` | `DeliveryTask.productId` |
| `OAuthAccessToken_refreshToken_idx` | `ExportTask.projectId` |
| `OAuthAccessToken_token_idx` | `Job.providerId` |
| `OAuthAuthorizationCode_code_idx` | `OAuthAccessToken.clientId` |
| `PersonalAccessToken_tokenHash_idx` | `OAuthAuthorizationCode.userId` |
| `PostWatermarkSetting_userId_idx` | `Project.groupId` |
| `UserSession_tokenHash_idx` | — |

**P2 · Upgrade cost.** The [list-index migration](../../prisma/migrations/20261017180100_add_list_and_foreign_key_indexes/migration.sql#L3) and [source-item GIN build](../../prisma/migrations/20261030120000_add_source_items/migration.sql#L8) use ordinary builds on existing tables. These block writes while building. Empty-table builds are cheaper. Budget for lock waits, disk, WAL and replay time. Evaluate concurrent builds with a deployment process that supports their transaction restrictions. [CREATE INDEX](https://www.postgresql.org/docs/current/sql-createindex.html#SQL-CREATEINDEX-CONCURRENTLY).

**P3 · Read and write volume.** These are cost predictions based on query structure. Prioritize by observed frequency, rows and latency.

| Workload | Likely cost and next comparison |
|---|---|
| [Reference checks](../../server/db/library-repository.ts#L554) and [raw purge](../../server/services/album-raw-purge.ts#L354) | Nine context expansions plus three other branches. Purge repeats text casts and substring matches per directory with per-row updates. Compare a single pass per table or maintained key references and bounded conditional batches. |
| [Album pages](../../server/db/project-repository.ts#L637) and [media folders](../../server/media-share/catalog.ts#L231) | Whole-project aggregates, tag expansion, regex tests and distinct selection repeat across pages. Compare cached facets, a lateral top-one cover per project and existence checks. Include large scopes and skewed albums. |
| [Queue monitor](../../server/queue/queue-manager.ts#L439) | The page limit follows ranking across the user's failed jobs. Compare selecting only groups that still need rows and indexed per-project top-N. Measure provider fallback separately. |
| [Libraries](../../server/db/library-repository.ts#L64), [campaigns](../../server/routes/campaigns.ts#L410), [storage](../../server/db/project-repository.ts#L2492) and [search](../../server/db/assistant-repository.ts#L615) | Parent pagination can still load every child. Storage materializes seven collections. Substring search plus count and deep offset can scan the same large set twice. Project narrow fields, bound child lists, use stable cursors and compare indexed search if frequent. |
| [Job saves](../../server/db/project-repository.ts#L2593) and [imports](../../server/queue/project-import-manager.ts#L365) | One or more round trips per row. Compare batched reads and writes preserving owner, status and version checks. Test large payloads and partial failure. |
| Claims and reapers | All three task tables have status/creation indexes. Reapers filter on heartbeat instead. A partial processing-heartbeat index helps only with enough in-flight rows to offset heartbeat write costs. Check null legacy heartbeats and session time zone because columns use timestamp without time zone. [PostgreSQL date/time types](https://www.postgresql.org/docs/current/datatype-datetime.html). |

## Tracking changes

From the root, `node docs/sql-audit/check.mjs` compares the working tree against [sources.tsv](sources.tsv) using the installed Babel parser. It checks the ledger for uncovered SQL lines and exits nonzero on differences. `--print` emits a candidate snapshot for review. Recheck changed queries and callers, then refresh reviewed ranges and findings before accepting a new baseline. Hashes use the first 80 bits of SHA-256 for drift detection. The checker reads files only. It does not rerun the separate PostgreSQL parser, judge safety, resolve dynamic aliases or detect changes to every enclosing authorization check. Re-scan for new drivers and SQL embedded in other formats.

**Remaining limits.** The [benchmark](performance.md) measures representative SQL and selected contention scenarios. Production traffic, role grants, dynamic branches and application-level races remain unverified. Any new database operation requires a reviewed plan and explicit approval.
