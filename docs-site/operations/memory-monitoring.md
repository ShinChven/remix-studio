# Memory Monitoring

Remix Studio exposes a lightweight memory snapshot endpoint and emits a periodic memory log line, so you can tell whether high container RSS is a real JavaScript leak or just native (Sharp / ffmpeg / Buffer) growth.

## What You Get

### 1. HTTP Endpoint

```
GET /api/internal/memory
```

Returns the current `process.memoryUsage()` snapshot in MB:

```json
{
  "rss": 420.3,
  "heapUsed": 180.1,
  "heapTotal": 210.5,
  "external": 85.2,
  "arrayBuffers": 12.4,
  "uptimeSec": 3724,
  "unit": "MB"
}
```

The endpoint is unauthenticated (same posture as `/healthz` and `/readyz`). It exposes only memory counters — no secrets, no user data.

::: warning
If your server is reachable from the public internet, restrict `/api/internal/*` at your reverse proxy.
:::

### 2. Periodic Log Line

Every 30 seconds the server prints:

```
[mem] rss=420.3MB heap=180.1/210.5MB ext=85.2MB
```

- `rss` — what the OS / container metrics see (the number on your dashboards).
- `heap` — V8 used / total.
- `ext` — native memory tied to V8 objects (Buffers, Sharp pipelines, etc.).

## Common Usage

One-off check:

```bash
curl -s localhost:3000/api/internal/memory | jq
```

Live trend in a terminal:

```bash
watch -n 2 'curl -s localhost:3000/api/internal/memory | jq'
```

Historical view from container logs:

```bash
docker logs -f <container> | grep '\[mem\]'
```

## How to Interpret

| Pattern | Likely cause |
|---|---|
| `rss` rises, `heap` flat, `ext` rises with `rss` | Investigate native allocations and large buffers. Compare idle and active periods before drawing conclusions. |
| `heap` rises monotonically and never drops after GC | Possible retained JavaScript objects. Compare snapshots under similar load. |
| Both spike during media jobs, then settle | Normal concurrent media processing peak. |
| `rss` stuck high long after activity ended | Expected V8 behaviour — pages are reused on the next spike. |

## When to Take a Heap Snapshot

Record the active job count, image sizes and [provider concurrency](/concepts/providers#concurrency) alongside the counters. Compare two similar workloads with an idle period between them. A single high reading cannot diagnose a leak.

Heap snapshots can pause the process, require extra memory and contain sensitive data. Use an isolated reproduction, keep the inspector private and protect the snapshot. If heap usage keeps growing across hours with no plateau, an example for that environment is

```bash
# Start the server with the inspector enabled
node --inspect dist-server/server.js
# Then open chrome://inspect in Chrome -> Memory -> Heap snapshot
```

Or dump programmatically from inside the process:

```ts
import v8 from 'v8';
v8.writeHeapSnapshot('/tmp/heap.heapsnapshot');
```

Copy the file out of the container and load it in Chrome DevTools' Memory tab.
