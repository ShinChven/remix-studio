# Handwritten SQL outside migrations

Ranges include the enclosing call and template delimiters. IDs map to the [findings](README.md). [The inventory](sources.tsv) also fingerprints nested SQL fragments individually. The costs below follow from the query shape and indexes in the migrations. See the [benchmark](performance.md) for measured plans and timings by ID.

## Application · 31 execution sites

Prisma tagged values are parameterized, including arrays, serialized JSON, interval inputs, patterns and IDs. The only unsafe-method call is constant. The three raw identifier expressions are limited to fixed names today. I found no request value inserted directly into application SQL syntax. Separate operator-controlled string construction is covered below.

| ID | Source and inclusive lines | Performance | Security | Correctness |
|---|---|---|---|---|
| A01 | [app 249](../../server/app.ts#L249) | One round trip per probe | Constant `SELECT 1`. Use tagged API for consistency | Connectivity only. Does not test schema readiness |
| A02 | [library 36–37](../../server/db/library-repository.ts#L36) | Single PK lock | Owner and ID | Shared lock spans callback, stabilizes library type. Child items can still change |
| A03 | [library 234–235](../../server/db/library-repository.ts#L234) | PK plus indexed child probe | Owner and ID | Exclusive lock conflicts with A02 during type change |
| A04 | [library 405–408](../../server/db/library-repository.ts#L405) | Two-ID array, sorted | Same owner for both | Stable lock order, validates both types. Check affected children when racing another move |
| A05 | [library 501–504](../../server/db/library-repository.ts#L501) | Distinct IDs then sorted locks | Owner and ID array | Empty array returns none. Does not lock trash. D1 |
| A06 | [library 584–587](../../server/db/library-repository.ts#L584) | Full owner reference expansion and deduplication. P3 | Bound candidate array, every branch scoped | Incomplete key set and deletion race. D1 |
| A07 | [notes 206–210](../../server/db/project-note-repository.ts#L206) | PK lookup, serializes appends | Note, project and owner checked | Transaction holds lock through length check and write. Live-project policy remains with caller |
| A08 | [project 379–389](../../server/db/project-repository.ts#L379) | Lateral top-one, index on project and creation time | Caller supplies authorized IDs. S6 | Deterministic ID tie break. Empty projects omitted as expected |
| A09 | [project 741–750](../../server/db/project-repository.ts#L741) | Expands all tags in project on each page. P3 | Owner and project | Array guard good. Counts occurrences. D5 |
| A10 | [project 1155–1159](../../server/db/project-repository.ts#L1155) | Casts three JSON columns to text per candidate. P3 | Owner, bound escaped LIKE pattern | Skips active jobs. Later write can lose updates. D3 |
| A11 | [project 1195–1197](../../server/db/project-repository.ts#L1195) | Same pattern over account album | Owner, bound pattern | Only image contexts. Check scope before deleting source files. D3, D4 |
| A12 | [project 1489–1502](../../server/db/project-repository.ts#L1489) | One JSON recordset, potentially large in memory | ID, owner and destination | Job remap omits ComfyUI inputs. D1 |
| A13 | [project 1528–1540](../../server/db/project-repository.ts#L1528) | One batch after project move, writes changed rows again | ID, owner and destination | Column names and types align. Check update count and reference versions. D1 |
| A14 | [project 1545–1557](../../server/db/project-repository.ts#L1545) | Similar batch, initial trash selection filters by owner then project | ID, owner and destination | Neither move nor remap counts asserted for trash. D1 |
| A15 | [project 2046–2061](../../server/db/project-repository.ts#L2046) | Indexed pending queue, returns full payload for worker | Global internal claim, worker bound | Single atomic claim. Incomplete enqueue possible. Q3 |
| A16 | [project 2080–2089](../../server/db/project-repository.ts#L2080) | Filters processing rows by heartbeat. P3 | Internal threshold bound | Fails after third timed-out claim, clears payload then. Null heartbeat never matches. Q3 |
| A17 | [project 2175–2190](../../server/db/project-repository.ts#L2175) | Indexed pending queue | Global internal claim | Atomic. Equal creation times have no secondary order. Q3 |
| A18 | [project 2207–2215](../../server/db/project-repository.ts#L2207) | Processing subset. P3 | Internal threshold bound | Null heartbeat excluded. Retry can leave partial imported project. Q3 |
| A19 | [project 2287–2302](../../server/db/project-repository.ts#L2287) | Indexed pending queue | Global internal claim | Atomic. Require external upload idempotency across retries. Q3 |
| A20 | [project 2315–2323](../../server/db/project-repository.ts#L2315) | Processing subset. P3 | Internal threshold bound | Can requeue while old worker still uploads. Null heartbeat excluded. Q3 |
| A21 | [project 2394–2399](../../server/db/project-repository.ts#L2394) | Groups gain-map sizes by project | Owner, optional project filter | Avoids duplicate key per row. Numeric conversion limits. D6 |
| A22 | [project 2400–2405](../../server/db/project-repository.ts#L2400) | Parses matching trash JSON | Owner, optional project filter | Ignores processing snapshots. Invalid numbers can fail total. D6 |
| A23 | [project 2823](../../server/db/project-repository.ts#L2823) | PK lock serializes workflow saves | Ownership checked earlier | Does not check matched row. D3 |
| A24 | [catalog 239–247](../../server/media-share/catalog.ts#L239) | Regex and DISTINCT ON across scope. P3 | Owner and preselected IDs, fixed patterns | Stable order. Data URL exclusion differs from ORM. D5, S6 |
| A25 | [catalog 248–256](../../server/media-share/catalog.ts#L248) | Second pass for tagged projects. P3 | Same as A24 | Guard length with CASE. D5 |
| A26 | [catalog 402–411](../../server/media-share/catalog.ts#L402) | Regex plus full tag expansion | Owner and project. Current callers check device folder first | Array guard good. Counts occurrences. D5 |
| A27 | [media poller 32–37](../../server/queue/media-processing-poller.ts#L32) | Status index, no order | Internal across owners | Lock released before update. Q2 |
| A28 | [post manager 136–138](../../server/queue/post-manager.ts#L136) | PK lock held through per-account inserts | Manual route checks owner. Scheduler is global | Row serialized but eligibility never rechecked. Q1 |
| A29 | [post manager 203–208](../../server/queue/post-manager.ts#L203) | Status/due index, unordered 100, reads all fields | Global scheduler | Standalone lock. Persistently failing rows can crowd out others. Q1 |
| A30 | [post manager 232–237](../../server/queue/post-manager.ts#L232) | Status/due index, unordered 10 | Global worker, owner checked before publish | No durable claim. Q1 |
| A31 | [queue manager 440–449](../../server/queue/queue-manager.ts#L440) | Window sort across failed jobs. P3 | Owner, fixed grouping expressions | Stable within group. SQL COALESCE differs from JS fallback for empty provider IDs. Separate hydration can race status changes |

## Fragment inventory · 15 calls

| Location | Calls | Review |
|---|---:|---|
| [Library 556–561](../../server/db/library-repository.ts#L556) | 4 | One fragment constructor and three raw expressions. Fixed Job, AlbumItem and TrashItem crossed with image, video and audio context arrays. Nine scans, each guarded for non-arrays. Narrow the helper's string argument to an identifier union. |
| [Library 568–572, 573–576, 577–581, 587](../../server/db/library-repository.ts#L568) | 4 | Three owner-scoped VALUES branches plus constant UNION ALL join. Deduplication happens once. See A06. |
| [Project 16–20 and 26–32](../../server/db/project-repository.ts#L16) | 2 | Fixed byte expressions. Null-safe key comparison avoids double-counting shared gain maps. Trash casts need valid JSON sizes. A21–A22. |
| [Project 2392](../../server/db/project-repository.ts#L2392) | 1 | Bound text array. An omitted list means all owned projects, an empty list means none. |
| [Catalog 243 and 252](../../server/media-share/catalog.ts#L243) | 2 | Bound list per project, empty case handled at line 229. Consider a single typed array for very large scopes. |
| [Queue manager 439](../../server/queue/queue-manager.ts#L439) | 2 | Two constant branches reused for projection and partitioning. No arbitrary group expression. A31. |

## Tests, tools and examples

| Source | Performance | Security | Correctness |
|---|---|---|---|
| [T01 · storage test 290–291](../../tests/integration/storage-ownership.test.ts#L290) | Repeated activity view scan | Current database, no interpolated data | Any lock waiter can satisfy the assertion. Tie it to the test's blocker and waiting session |
| [T02–03 · setup 23 and 24](../../tests/support/integration-global-setup.ts#L23) | Forced disconnect and whole database recreation | Administrator connection, interpolated identifier | DROP then CREATE are separate and irreversible. S1 |
| [O01 · restore 75](../../docker/restore.sh#L75) | Scans sessions and requests termination | Unescaped literal | Clients may reconnect before drop. S2 |
| [O02–03 · restore 83 and 91](../../docker/restore.sh#L83) | Database replacement | Unescaped identifiers, elevated role | Drop succeeds independently of create and reload. S2 |
| [O04 · restore 95–100](../../docker/restore.sh#L95) and [O05 · backup 54–62](../../docker/backup.sh#L54) | Full stream, maximum compression at backup | Runtime SQL from trusted archive required, no owner or ACL export | Check error handling, access policy and completeness. S2 |
| [F01–03 · drift test 12–14](../../tests/integration/migrations.test.ts#L12) | String comparison only | No execution of the three literals | Known differences. Exact text comparison is formatting-sensitive. M4 |
| [E01–02 · architecture 216–228 and 266–272](../../agent/export-streaming-architecture.md#L216) | Ordered claim and stale-row update | Illustrative bound worker, global tasks | Example omits attempts increment and terminal payload clearing. Prefer A15–16 |
| [E03–05 · campaign plan 210, 214, 218](../../agent/social-media-campaigns-plan.md#L210) | Bounded reads, per-account insert | Illustrative scheduler only | Mixed-case names unquoted, incomplete VALUES example, no durable claim. Do not copy into runtime. Q1 |
