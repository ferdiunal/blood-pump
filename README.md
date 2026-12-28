# blood-pump

A job queue on Redis for [Blood](https://github.com/anomalyco/blood) 0.0.25, written entirely in Blood. It speaks the same protocol as [BullMQ](https://bullmq.io): it runs BullMQ's own Lua scripts on the same keys, so Blood and Node.js programs can add, process and watch each other's jobs.

- **Queues:** delays, priorities, LIFO, retries with backoff, deduplication, bulk adds, automatic removal, global concurrency and rate limits, metrics (also for Prometheus)
- **Workers:** concurrency, lock renewal, recovery of stalled jobs, rate limiting, cancellation, pausing, graceful stop, processing by hand
- **Flows:** trees of jobs across queues, whose parents run once their children have finished
- **Schedulers:** cron patterns with time zones, fixed intervals, limits, start and end dates
- **Queue events:** follow a queue from anywhere, and resume where you stopped
- **Connections:** single servers, Redis Cluster, TLS

## Use

Add it to your `package.blood` as a Git dependency, with the full commit SHA you want, and run `blood pkg lock`:

```blood
deps: [
    Dep {
        name: "bullmq"
        source: .Git { url: "https://github.com/ferdiunal/blood-pump.git", rev: "SHA" }
        caps: [.Clock, .Fs, .Net, .Random, .Env, .Scheduler, .Stdio]
    }
]
grants: [
    Grant { via: ["bullmq", "redis"], caps: [.Clock, .Fs, .Net, .Random] }
    Grant { via: ["bullmq", "redis", "tls.io"], caps: [.Fs, .Net] }
    Grant { via: ["bullmq", "schedule"], caps: [.Clock] }
    Grant { via: ["bullmq", "time"], caps: [.Fs] }
    Grant { via: ["bullmq", "tls"], caps: [.Fs] }
]
```

Everything needs the `bullmq.Redis` service. Provide it once in `main`:

```blood
pub fn main() -> u8 {
    provide { std.sys.Host, std.tasks.PoolTasks, bullmq.Redis.Live } {
        ...
    }
}
```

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

Run children before their parent, possibly in other queues:

```blood
let flows = bullmq.FlowProducer.open()?
let _ = flows.add(bullmq.FlowJob {
    name: "bind"
    queue: "reports"
    children: [bullmq.FlowJob { name: "page", queue: "pages", data: bullmq.json(n) } for n in 1..5u64]
})?
```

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

[`examples/`](examples/src) has complete programs. They use `REDIS_URL`, or a server on localhost:

```sh
cd examples
blood run examples.worker.main
blood run examples.producer.main
```

`blood map --sig bullmq` lists the API, and `blood show --docs bullmq.WorkerOptions` explains one item.

## Know before you use it

- **At least once:** a job whose worker dies, or cannot renew its lock, runs again. Make processors safe to repeat.
- **Clusters:** all keys of a queue must be on one node. Use a prefix with a hash tag, such as `prefix: "{bull}"`, for queues, workers, flows and events alike.
- **TLS:** version 1.3 only and without client certificates. Blood's TLS has not been audited. Stopping an idle worker takes up to a second over TLS.
- **Sentinel** is not supported.
- **Cron time zones** are read from the system's time zone database, which small container images may lack. UTC, the default, needs none.

## Develop

The tests need a Redis server on localhost, at `REDIS_URL`, or a cluster with a node at `REDIS_CLUSTER`. They create queues with the prefix `{test}` and delete them again.

```sh
blood check
blood test
```

`lua/` holds BullMQ's scripts. After changing them, run `blood run tools/embed_lua.blood` to update `src/lua.blood`.

## Licence

The scripts in `lua/` and their copies in `src/lua.blood` are part of BullMQ and under its [MIT licence](lua/LICENSE).
