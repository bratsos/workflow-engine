# Large Payloads and the Claim Check

A claim check stores a large JSON value in the configured `BlobStore` and leaves a small reference in its database row. The threshold is configurable. Database, driver and queue limits still apply.

## What problem the claim check solves

An inline 4 MiB step result adds 4 MiB of JSON whenever that result is fetched. Spilling keeps operational rows small. A replay that needs the value still pays to fetch and decode it. Use metadata reads for status checks and narrow step selection before resolving large results.

The engine stores stage outputs in the shared `BlobStore` and records `outputData._artifactKey` on the stage. Two other fields can spill.

- **Durable step results** (`workflow_steps.result`) spill automatically when a step ledger is configured.
- **Job payloads** (`job_queue.payload`) carry configuration and optional transport data. For a queue with a message size limit, leave room for envelope fields and metadata when choosing the spill threshold.

Values at or below the threshold stay inline. The step ledger and spilling job transport resolve references before returning values to the caller. Push consumers that bypass the transport must resolve the job payload themselves.

```typescript
/** What is stored inline in place of a spilled value. */
interface SpillRef {
  readonly $wfSpill: 1;
  readonly key: string;
  readonly bytes: number;
}

declare function isSpillRef(value: unknown): value is SpillRef;
```

`SpillRef`, `isSpillRef` and `SPILL_REF_MARKER` (`"$wfSpill"`) are exported
from the root entry, so a custom `StepLedger` or `JobTransport` can recognise
a reference it did not create.

The underlying codec is encapsulated by the `PayloadSpill` interface, instantiated via `createPayloadSpill`:

```typescript
export interface PayloadSpillOptions {
  blobStore: BlobStore;
  thresholdBytes?: number;
}

export interface PayloadSpill {
  readonly thresholdBytes: number;
  pack(key: string, value: unknown): Promise<unknown>;
  unpack(value: unknown): Promise<unknown>;
  getMany?(keys: readonly string[]): Promise<Map<string, unknown>>;
  deleteUnder(
    prefix: string,
    keep?: Iterable<string>,
    keepUnder?: Iterable<string>,
  ): Promise<void>;
  deleteKey?(key: string): Promise<void>;
}
```

- `pack(key, value)` serialises `value` to JSON to compute its UTF-8 byte length. If `value` is `null`, `undefined`, not JSON-serialisable, already a `SpillRef`, or its serialised length does not exceed `thresholdBytes`, `pack` returns `value` untouched. If the byte length exceeds `thresholdBytes`, it writes `value` to `blobStore.put(key, value)` and returns a `SpillRef`.
- `unpack(value)` checks `isSpillRef(value)`. If it is not a reference, it returns `value` untouched. If it is a `SpillRef`, it fetches the value via `blobStore.get(value.key)`. If `blobStore.get` throws or returns `null` or `undefined`, it throws `SpilledPayloadUnavailableError`.
- `getMany(keys)` returns a map of exact keys found. Provide a batched `BlobStore.getMany` to avoid one lookup per listed result. Chunk large key sets to stay within driver bind limits and your memory budget. Scoped readers must use the same transaction and decoding policy for both read methods. Missing keys or a failed batch fall back to `unpack` for per-key diagnostics.
- `deleteUnder(prefix, keep, keepUnder)` checks each listed key against the literal, case-sensitive prefix. It skips exact keys in `keep` and subtrees in `keepUnder`. A broad or case-insensitive listing must never authorize deleting a different stage’s blob.
- `deleteKey(key)` (optional) deletes exactly one key. The step ledger decorator uses it to delete a blob nothing names any more; a hand-written `PayloadSpill` without it leaves those blobs to `deleteUnder`.

## Durable step results (automatic)

Step result spilling is **automatic**. Whenever a `stepLedger` is supplied to `createKernel`, the kernel automatically wraps that ledger with `withStepResultSpill`:

```typescript
// Inside createKernel:
const stepLedger = config.stepLedger
  ? withStepResultSpill(
      config.stepLedger,
      createPayloadSpill({
        blobStore,
        ...(config.spillThresholdBytes !== undefined
          ? { thresholdBytes: config.spillThresholdBytes }
          : {}),
      }),
    )
  : undefined;
```

`withStepResultSpill(ledger, spill)` decorates every ledger read and write method:
- `claim`: Packs `record.result` before claiming the row, and resolves `record.result` on the returned outcome.
- `get`: Reads the record and resolves `record.result` if spilled.
- `update`: Packs `patch.result` if present before calling the underlying ledger update, then resolves the returned record.
- `compareAndSet`: Packs `patch.result` if present before executing the compare-and-set, then resolves the returned record. A compare-and-set that does not apply (and a `claim` that finds the row) deletes the blob it packed: nothing names it.
- `list` batches distinct spilled results when the store supports `getMany`. Results retain ledger order. `listStepRows` applies the step filter before fetching blobs.
- A successful `update` or `compareAndSet` that stores a new spilled result retires the previous per-write key on a best-effort basis.
- `clear`: Clears the stage ledger rows first, then calls `spill.deleteUnder` on `stepSpillPrefix(stageRecordId)` and `stepWriteSpillPrefix(stageRecordId)` to purge spilled blobs. Cleaning up rows before deleting blobs ensures that an intermediate failure leaves an orphaned blob rather than an orphaned reference pointing to missing storage.
- `clearExcept`: Forwards directly to the underlying ledger if implemented, retaining blobs for any `keepStepIds` so that preserved rows remain readable on subsequent replays.

Each new step write has a unique key under `workflow-v2/spill/step-writes/${encodeURIComponent(stageRecordId)}/${encodeURIComponent(stepId)}/`. A losing compare-and-set cannot overwrite the winning value. Cleanup also accounts for flat keys under `workflow-v2/spill/steps/${encodeURIComponent(stageRecordId)}/`. Replacing a spilled result inline may leave its previous blob until the ledger is cleared or the run purged.

Spilling reduces the bytes in the operational row. Replay still fetches the complete value when needed. Measure total bytes read and stored, including the blob table or object store. Keep large data out of repeated step outputs when a stable artifact key suffices.

## Job payloads (opt-in at wiring)

Unlike the step ledger, which is entirely internal to the kernel, the `JobTransport` is shared between the kernel (which enqueues jobs) and the host worker (which dequeues and executes jobs). Consequently, job payload spilling cannot be wrapped invisibly inside `createKernel`. It is **opt-in at wiring time**.

To enable job payload spilling, wrap your `JobTransport` in `createSpillingJobTransport` before passing it to both the kernel and the host:

```typescript
import {
  createKernel,
  createPrismaBlobStore,
  createPrismaJobQueue,
  createSpillingJobTransport,
} from "@bratsos/workflow-engine";
import { createNodeHost } from "@bratsos/workflow-engine-host-node";

const blobStore = createPrismaBlobStore(prisma);
const rawTransport = createPrismaJobQueue(prisma);

const spillingTransport = createSpillingJobTransport(rawTransport, {
  blobStore,
  // thresholdBytes defaults to 65_536 (64 KiB)
});

const kernel = createKernel({
  persistence,
  blobStore,
  jobTransport: spillingTransport, // Enqueue packs payloads
  // ... other kernel config
});

const host = createNodeHost({
  kernel,
  workerId: "worker-1",
  jobTransport: spillingTransport, // Dequeue unpacks payloads
  // ... other host config
});
```

`SpillingJobTransportOptions` is `PayloadSpillOptions` plus the fairness path:

```typescript
export interface SpillingJobTransportOptions extends PayloadSpillOptions {
  /** Dotted payload path naming the fairness group; defaults to the wrapped transport's `fairnessGroupBy`. */
  groupBy?: string;
}
```

The decorator intercepts specific transport methods:
- **Packs on**: `enqueueParallel(jobs)`. For each job whose `payload` is defined, it packs the payload under `workflow-v2/spill/jobs/${encodeURIComponent(job.workflowRunId)}/${encodeURIComponent(job.stageId)}.json`.
- **Reads.** `dequeue()` unpacks one job. `getJobsByWorkflowRun(runId, options)` batches distinct spilled payloads when possible. Pass `{ includePayload: false }` for metadata. Narrow by `jobId`, `stageId` or `statuses` and check returned rows because custom transports may ignore the filters.
- **Deletion.** `deleteByRunAndStages` removes queue rows first. The decorator lists the relevant prefix once and deletes only exact keys for the selected stages.
- **Forwarding arguments.** Forward the acknowledgement fence on `complete`, `suspend`, `fail`, `defer` and `touchJob`. Preserve the optional `jobIds` filter on `cancelByRun` so cancellation cannot affect a replacement job. Delegate `releaseStaleJobs` directly. Expose `expireRunawayJobs`, `expireExplicitDeadlines`, `adoptWorkerId` and `defer` only when the wrapped transport supports them.

### Spilling and per-group fairness

A queue with fairness on (`createPrismaJobQueue(prisma, { fairness: { maxConcurrentPerGroup, groupBy: "config.tenantId" } })`, see 05-persistence-setup.md) reads the group off the payload row. Replacing that payload with a claim check would hide the configured path and collapse every spilled job into one anonymous group — losing starvation protection for exactly the tenants whose payloads are largest. So the decorator discovers the wrapped queue's `fairnessGroupBy` (or takes an explicit `groupBy` of its own), and when a payload is about to spill it hoists the string or number at that path onto `EnqueueJobInput.groupKey` before packing, so the row still carries `_groupKey`; the fairness statement falls back to `_groupKey` when the configured path is absent from the row. Inline payloads are not touched, and a job that already carries `groupKey` keeps it. The wrapper re-exposes the path as its own `fairnessGroupBy`.

## The threshold and how to change it

The default soft threshold is defined by `DEFAULT_SPILL_THRESHOLD_BYTES = 65_536` (64 KiB).

Tune this threshold using measured payload distributions, replay latency and message limits. Measure the complete serialized envelope, including transport metadata. Database compression and out-of-line storage can reduce row size, but selecting the entire JSON column still transfers its contents. A lower threshold trades smaller operational rows for more blob I/O.

To tune or disable spilling, pass `spillThresholdBytes` to `createKernel` and `thresholdBytes` to `createSpillingJobTransport`:

```typescript
const kernel = createKernel({
  // ...
  blobStore,
  spillThresholdBytes: 128 * 1024, // Raise threshold to 128 KiB
});

const spillingTransport = createSpillingJobTransport(transport, {
  blobStore,
  thresholdBytes: 128 * 1024,
});
```

To disable new step spills, configure the kernel threshold as follows.

```typescript
const kernel = createKernel({
  // ...
  blobStore,
  spillThresholdBytes: Number.POSITIVE_INFINITY,
});
```

Set `thresholdBytes: Number.POSITIVE_INFINITY` separately on the job transport to stop new job spills. Keep both decorators and a shared store so existing references continue to resolve.

## What is not spilled and why

Only two locations in the database schema participate in claim-check spilling:
- `workflow_steps.result`
- `job_queue.payload`

The engine deliberately **does not spill** the following columns:
- `workflow_runs.input`, `workflow_runs.output`, and `workflow_runs.config`
- `workflow_stages.suspendedState`
- `workflow_annotations.value` and `payload`
- `workflow_logs.metadata`

The reason is architectural: the run, stage, annotation, and log tables constitute the consumer-facing read model. External SQL dashboards, business intelligence pipelines, operational queries, and reporting views query these tables directly. Replacing values with JSON pointer references in those tables would break external queries and require consumers to implement custom resolution logic.

In contrast, `workflow_steps` and `job_queue` represent private engine plumbing. Stages and hosts interact with them strictly through the engine's kernel and transport ports, making the claim check completely invisible to application code.

Furthermore, stage outputs did not need claim checks added: stages already write outputs to `BlobStore` when producing artifacts, recording only the key (`outputData._artifactKey`) on the stage record.

## When the blob store is not shared

Claim checks require that every process executing, resuming, or polling a run has access to the exact same `BlobStore`.

If a worker or host process attempts to unpack a spilled reference using a `BlobStore` that does not contain the key—for instance, if one process uses `createPrismaBlobStore` while another uses a disconnected `InMemoryBlobStore`, or if separate workers connect to different storage buckets—the unpack operation fails with `SpilledPayloadUnavailableError`:

```
Spilled payload "workflow-v2/spill/steps/stage-123/step-1.json" is not in the blob store. Every process that executes or polls a run must share one BlobStore (see createPrismaBlobStore).
```

`SpilledPayloadUnavailableError` exposes:
- `key`: The missing blob key that failed resolution.
- `cause`: The underlying error thrown by `blobStore.get(key)`, if one occurred.

Because the kernel's `blobStore` configuration option is mandatory, and `createSpillingJobTransport` requires a `blobStore` in its options, the engine prevents configurations where data could be spilled without an available storage backend.

## The push-handler caveat

Hosts that poll for work via `host.processAvailableJobs()` or use `transport.dequeue()` automatically run through `spill.unpack`.

However, serverless architectures often ingest messages through push handlers where the queue service delivers directly to an HTTP or worker handler (such as a Cloudflare Queue consumer or an AWS Lambda triggered by SQS). When code constructs a job structure directly and calls `host.handleJob(msg)`, it bypasses `transport.dequeue()` and therefore bypasses the automatic unpack logic.

In this scenario, `msg.payload` may still be a raw `SpillRef` object `{ $wfSpill: 1, key: "...", bytes: ... }`. Push consumers must unpack the payload explicitly before invoking `host.handleJob`:

```typescript
import { createPayloadSpill } from "@bratsos/workflow-engine";

const spill = createPayloadSpill({ blobStore });

export async function handleQueueMessage(msg: QueueMessage) {
  const { startedAt, payload, ...job } = msg.body;
  return host.handleJob({
    ...job,
    startedAt: startedAt == null ? undefined : new Date(startedAt),
    payload: (await spill.unpack(payload)) as Record<string, unknown>,
  });
}
```

Inline values pass through `unpack` without a store read. Keep the job ID, attempt and lease stamp from the original claim. Forward the retry policy and lease settings. Use the [push retry contract](03-runtime-setup.md#handle-a-single-job) to acknowledge or retry the returned outcome.
