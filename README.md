![blood-pump: a job queue on Redis, written entirely in Blood](assets/cover.png)

# blood-pump

A job queue on Redis for [Blood](https://github.com/anomalyco/blood) 0.0.30, written entirely in Blood. It speaks the same protocol as [BullMQ](https://bullmq.io): it runs BullMQ's own Lua scripts on the same keys, so Blood and Node.js programs can add, process and watch each other's jobs.

- **Queues:** delays, priorities, LIFO, retries with backoff, deduplication, bulk adds, automatic removal, global concurrency and rate limits, metrics (also for Prometheus)
- **Workers:** concurrency, lock renewal, recovery of stalled jobs, rate limiting, cancellation, pausing, graceful stop, processing by hand
- **Flows:** trees of jobs across queues, whose parents run once their children have finished
- **Schedulers:** cron patterns with time zones, fixed intervals, limits, start and end dates
- **Queue events:** follow a queue from anywhere, and resume where you stopped
- **Connections:** single servers, Redis Cluster, TLS
- **[Dashboard](#dashboard):** a web page that shows nodes, groups, running jobs and events as they happen

It also has groups, batches, a time limit for jobs, and return values that survive a failed attempt. Those are not part of BullMQ; see [below](#beyond-bullmq).

## Use

Add it to your `package.blood` as a Git dependency, with the full commit SHA you want, and run `blood pkg lock`:

```blood
ffi: Ffi {}
deps: [
    Dep {
        name: "bullmq"
        source: .Git { url: "https://github.com/ferdiunal/blood-pump.git", rev: "SHA" }
        caps: [.Clock, .Fs, .Net, .Random, .Env, .Scheduler, .Stdio]
        allow_ffi: true
    }
    Dep { name: "tls", source: .Blood, caps: [.Fs] }
]
grants: [
    Grant { source: .Blood, via: ["bullmq", "redis"], caps: [.Clock, .Fs, .Net, .Random] }
    Grant { source: .Blood, via: ["bullmq", "redis", "tls.io"], caps: [.Fs, .Net] }
    Grant { source: .Blood, via: ["bullmq", "schedule"], caps: [.Clock] }
    Grant { source: .Blood, via: ["bullmq", "time"], caps: [.Fs] }
]
```

`ffi` and `allow_ffi` are there because the library handles its sockets through `std.os.Libc`. It compiles no C code of its own.

Everything needs the `bullmq.Redis` service. Provide it once in `main`, after a layer for TLS:

```blood
pub fn main() -> u8 {
    provide { std.sys.Host, std.tasks.PoolTasks, tls.Disabled, bullmq.Redis.Live } {
        ...
    }
}
```

`tls.Disabled` is for plain `redis://`: with it, a `rediss://` connection fails with `Error.Disabled`. For TLS, add the AWS-LC package to `deps`:

```blood
Dep { name: "tls.awslc", source: .Blood, caps: [.Fs, .Random], allow_ffi: true }
```

and provide it in place of `tls.Disabled`:

```blood
provide { std.sys.Host, std.tasks.PoolTasks, tls.awslc.Sys, tls.awslc.Live, bullmq.Redis.Live } {
    ...
}
```

Blood also has `tls.Unaudited`, which the tests here use: it is not for production, and `tls.awslc` is.

Add jobs:

```blood
let queue = bullmq.Queue.open("emails")?
defer queue.close()
let _ = queue.add("welcome", Email { to: "ada@example.com" }, attempts: 3, backoff: .Exponential(500))?
let _ = queue.add("reminder", Email { to: "ada@example.com" }, delay_ms: 60_000)?
```

Process them. The value a processor returns is stored with the job, and `.Err` makes it fail or try again:

```blood
let worker = bullmq.Worker.open("emails", concurrency: 10)?
defer worker.close()
worker.run() { mut job, ctx =>
    match try job.decode<Email>() {
        .Ok(email) => .Ok(bullmq.json(send(email))),
        .Err(e) => .Err(.Unrecoverable("$e")),
    }
}?
```

`run` returns after another task has called `worker.stop()`. Returning `.Err(.Unrecoverable(…))` fails a job without further attempts.

Or take jobs one by one, without `run`. The lock token lets another request or process end the job later:

```blood
let job = worker.next_job()?.get()?
let token = job.lock_token()
// … later, with any worker of the queue:
let held = worker.held_job(job.id, token)?.get()?
held.move_to_completed("done")?
```

A queue can give defaults to its jobs. A job that wants none for an option says so, which is how it gets zero, `false` or no backoff:

```blood
let queue = bullmq.Queue.open("email", job: bullmq.JobOptions { delay_ms: 5_000, attempts: 3 })?
let _ = queue.add("welcome", data)?                              // in five seconds, up to three times
let _ = queue.add("reset", data, without_default: [.Delay])?     // now, up to three times
```

Run children before their parent, possibly in other queues:

```blood
let flows = bullmq.FlowProducer.open()?
let _ = flows.add(bullmq.FlowJob {
    name: "bind"
    queue: "reports"
    children: [bullmq.FlowJob { name: "page", queue: "pages", data: bullmq.json(n) } for n in 1..5u64]
})?
```

`flows.add(flow, defaults)` takes defaults for the jobs of each queue in that call, by the queue's name.

Repeat a job, here at nine on weekdays:

```blood
let _ = queue.upsert_scheduler("daily", pattern: "0 9 * * 1-5", tz: "Europe/Istanbul")?
```

Follow a queue:

```blood
let events = bullmq.QueueEvents.open("emails")?
defer events.close()
while events.next()? is .Some(event) {
    if event.kind is .Failed { reason } { report(event.job_id, reason) }
}
```

## Beyond BullMQ

BullMQ Pro, a commercial product, has features of this kind. What follows was written for this library from Pro's public documentation. It shares neither code nor data with Pro, so do not use both on one queue. Jobs without a group stay fully compatible with BullMQ. Node.js programs can add jobs to a group too, by setting `group: { id }` in their options, but **a queue with groups needs this library's workers only**: BullMQ's do not know about groups.

**Groups** take turns, so that a customer with a thousand jobs does not hold up the others. Jobs without a group go first:

```blood
let _ = queue.add("invoice", order, group: bullmq.Group { id: customer })?

let worker = bullmq.Worker.open("emails", concurrency: 50, group: bullmq.GroupLimits {
    // For each customer, across all workers.
    concurrency: 2
    rate_limit: bullmq.RateLimit { max: 100, duration_ms: 1_000 }
})?
```

`Group` also has a priority and a maximum size. `queue.set_group_concurrency` and `queue.set_group_rate_limit` make exceptions for single groups, `queue.pause_group` stops one, and `queue.groups()` lists them. A processor can return `.Err(.GroupRateLimited { delay_ms: 5_000 })` when, for example, an API asks it to slow down for one customer.

**Batches** hand several jobs to the processor at once. This one waits up to a second for at least 10 jobs, and fails only those that could not be delivered:

```blood
worker.run_batches(bullmq.BatchOptions { size: 50, min_size: 10, timeout_ms: 1_000 }) { mut batch, _ =>
    for i in 0..batch.jobs.len() {
        if (try deliver(batch.jobs[i])) is .Err(e) { batch.fail(i, e) }
    }
    .Ok(())
}?
```

With `group_affinity: true` a batch never mixes groups.

**Saved return values** let a retry continue where the last attempt stopped, even if its worker died:

```blood
worker.run() { mut job, _ =>
    for page in (job.return_value.as_u64() ?? 0)..PAGES {
        if (try import(page)) is .Err(e) { return .Err(.Failed("$e")) }
        if (try job.save_return_value(page + 1)) is .Err(e) { return .Err(e) }
    }
    .Ok(job.return_value.clone())
}?
```

**Time limits:** with `ttl_ms` in `WorkerOptions`, or `ttl_ms_by_name` for some jobs, an attempt that takes longer is interrupted and fails. Processors that compute without waiting should check `ctx.is_cancelled()`.

## Examples

[`examples/`](examples/src) has complete programs. They use `REDIS_URL`, or a server on localhost:

```sh
cd examples
blood run examples.worker.main
blood run examples.producer.main
blood run examples.groups.main
```

`blood map --sig bullmq` lists the API, and `blood show --docs bullmq.WorkerOptions` explains one item.

## Dashboard

[`dashboard/`](dashboard) serves a web page that shows what your queues are doing. It also shows workers and jobs of Node.js programs.

```sh
cd dashboard
blood run dashboard.main
```

Then open <http://localhost:3000>. The page is live: the server sends every change as it happens, usually within a quarter of a second.

- **Overview:** how many jobs are waiting, delayed, running, completed and failed, for all queues or one of them, with line charts of the last 5 minutes, hour or 24 hours
- **Nodes:** the Redis servers with their replicas, and the workers and event listeners connected to them
- **Groups:** whose turn it is, which groups are paused or at a limit, and how many of their jobs are waiting and running
- **Observers:** the running jobs of a queue with their progress and the values they have saved so far, next to the queue's events
- **Jobs:** the jobs in each state, with their data, results, errors and logs

The chart of finished jobs starts with what the queues' events in Redis still tell, so it also covers the time before you started the dashboard. A queue keeps about 10,000 events; busy ones reach back less than a day. How many jobs were waiting, delayed or running is only known from the time the dashboard was started, and forgotten when it stops.

These environment variables change where it looks and listens:

| Variable | Meaning | Default |
| --- | --- | --- |
| `REDIS_URL` | the Redis server | `redis://127.0.0.1:6379` |
| `REDIS_CLUSTER` | URLs of some nodes of a cluster, separated by commas, instead of `REDIS_URL` | |
| `REDIS_CA` | PEM certificates to trust instead of the system's | |
| `BULLMQ_PREFIX` | the prefix of the queues | `bull` |
| `DASHBOARD_PORT` | the port to listen on | `3000` |

It is built without TLS. For a `rediss://` server, which `REDIS_CA` is for, add `tls.awslc` to [`dashboard/package.blood`](dashboard/package.blood) and provide it in [`dashboard.blood`](dashboard/src/dashboard.blood) instead of `tls.Disabled`, [as above](#use).

The dashboard only looks: it cannot change jobs or queues. It has no login, so it only answers on the machine it runs on. To see it from elsewhere, forward the port with `ssh -L 3000:localhost:3000 your-server`.

## How a worker spends its time

Redis runs one command at a time, so a busy queue is as fast as Redis gets through its jobs. A worker here is built to keep Redis working and to stay out of its way:

- **Quick jobs end many at a time.** A slot that has processed a job does not wait for Redis. It goes on with the next job, and when it runs out of jobs it ends all of them in one round trip, which also brings the next ones. Redis then reads five or more commands at once instead of one.
- **One connection takes commands ahead of the replies.** The worker sends what ends a batch of jobs and reads the replies later, after it has processed the next batch and sent that too. It takes the replies as they come and does not wait for a whole batch. So Redis always has work, and a single slot does all of it for quick jobs: no thread sleeps and wakes for each job. This connection is the worker's own, next to the pool. If it fails, the worker goes on with the pool and opens a new one after a second.
- **Jobs that take 50 microseconds or more get a slot each**, as `concurrency` promises. A job that turns out slow among quick ones holds the others up for a few milliseconds at most.
- **A lost reply does not strand a job.** If the connection breaks while jobs are being ended, the worker ends them again. If Redis had ended them already and handed out the next jobs, the worker finds those by its lock token and processes them. Without that, they would stay active until their locks expire, and count as stalled. The same goes for a job that is to be retried, delayed or put back because of a rate limit.
- **A cluster may move the queue while workers run.** Commands follow the keys to their new node. While a slot is half way, or its node is gone and no replica has taken over yet, they wait for up to `response_timeout_ms` and then report the error. Only a command that is under way when its connection breaks fails at once, since it may have got through. Workers keep trying to end the jobs they hold.

## Benchmarks

How many jobs a second one worker gets through, next to BullMQ 6.9 on Node.js 22. The jobs do nothing, so this is what the queue itself costs, not what a real workload reaches: a job that takes 50 ms is done 4,000 times a second at a concurrency of 200, whatever the queue.

| | blood-pump | Node.js | blood-pump, Redis 1 ms away | Node.js, Redis 1 ms away |
|---|---:|---:|---:|---:|
| Processing, concurrency 1 | 19,000 | 12,700 | 850 | 650 |
| Processing, concurrency 10 | 34,000 | 29,000 | 6,000 | 5,200 |
| Processing, concurrency 50 | 35,100 | 31,500 | 30,600 | 26,200 |
| Processing, concurrency 200 | 34,400 | 33,000 | 32,200 | 25,600 |
| Processing, concurrency 1,000 | 31,400 | 31,200 | 31,100 | 13,500 |
| Jobs of 10 ms, concurrency 200 | 18,500 | 16,300 | 16,600 | 12,800 |
| Adding in bulk, 1,000 jobs a call | 61,000 | 43,000 | 57,500 | 40,400 |

These are medians of 3 to 7 runs, taken in turns, with Blood 0.0.25 on a cloud machine with 8 cores of its own (Intel Xeon, 16 threads) that also ran Redis 7.0 and nothing else. For the two columns on the right, a proxy held back every byte so that a `PING` took 1 ms. A difference of less than 5% says little.

- **From a concurrency of 10 on, a Redis next door is the limit.** It runs one script at a time, and BullMQ's scripts take it about 28 microseconds a job here. This library keeps it busy 96 to 100% of the time, Node.js 93 to 100%.
- **The worker itself** needs about 9 microseconds of CPU time a job, Node.js about 29.
- **Adding jobs one at a time** is not in the example. From one task, it came to 23,900 a second, and to 18,900 with Node.js; from 200 tasks at once to 68,400 and 64,900. In between, Node.js is ahead: 56,300 to 49,800 from 10 tasks, 63,700 to 58,000 from 50. With Redis 1 ms away it is the other way round there: 5,800 to 15,700, and 22,800 to 42,000.
- **TLS and clusters** have been tested, but not measured against Node.js.

To repeat it, with a Redis server on localhost or at `REDIS_URL`:

```sh
cd examples
blood run --release examples.benchmark.main -- 60000 10      # jobs, concurrency
blood run --release examples.benchmark.main -- 20000 200 10  # jobs of 10 ms
cd node && npm install bullmq
node benchmark.mjs 60000 10
```

## Know before you use it

- **At least once:** a job whose worker dies, or cannot renew its lock, runs again. Make processors safe to repeat.
- **Clusters:** all keys of a queue must be on one node. Use a prefix with a hash tag, such as `prefix: "{bull}"`, for queues, workers, flows and events alike.
- **TLS:** version 1.3 only and without client certificates, which Blood's Redis package does not offer. Which TLS runs is [your choice of layer](#use). Stopping an idle worker takes up to a second over TLS. A worker has no connection of its own over TLS: there, two slots take turns at ending quick jobs, each on a connection of the pool.
- **Sentinel** is not supported.
- **Lost connections:** a worker waits for Redis and goes on. Elsewhere, a command on a connection that broke fails, and the caller decides whether to repeat it. A connection left alone for 5 seconds is tested before use.
- **Unexpected replies:** an `EXEC` without an item for each command, and a `SCRIPT EXISTS` without one for each script, are errors, and that connection is not used again. `PING` must be answered with `PONG` when a pool is opened and when a connection is tested after a rest; other new connections and the lines workers end jobs on are not pinged. Where a reply that cannot be read would pass for "no job" or "done" (reading a job, its state or lists of jobs, counting, taking, finishing, delaying, events), the call fails. Other commands still read such a reply as empty or zero. The command is not repeated: whether its script ran is then unknown.
- **Cron time zones** are read from the system's time zone database, which small container images may lack. UTC, the default, needs none.

## Develop

`tools/test.sh` checks and tests everything against a Redis server that it starts in Docker and removes again:

```sh
tools/test.sh
REDIS_IMAGE=redis:7.2-alpine tools/test.sh
```

Without Docker, or to test a cluster, run `blood check` and `blood test` yourself. The tests then need a Redis server on localhost, at `REDIS_URL`, or a cluster with a node at `REDIS_CLUSTER`. They create queues with the prefix `{test}` and delete them again. Some of them count milliseconds, so set `BLOOD_JOBS=1`, as the script does, if they fail when run side by side.

`lua/` holds BullMQ's scripts, unchanged, and five of our own: `groups`, `takeBatch`, `saveReturnValue`, `countFinished` and `heldJobs`. After changing them, run `blood run tools/embed_lua.blood` to update `src/lua.blood`. The dashboard's page is in `dashboard/web`; after changing it, run `blood run tools/embed_page.blood`.

## Licence

The scripts in `lua/`, except for the five of our own, and their copies in `src/lua.blood` are part of BullMQ and under its [MIT licence](lua/LICENSE).
