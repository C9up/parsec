# @c9up/parsec

Metrics for the Ream framework. Throughput, latency and error rate — the three
numbers an application is blind without.

```bash
pnpm add @c9up/parsec
```

## Why

`@c9up/spectrum` gives you logs. Logs tell you what happened to one request;
they do not tell you that p99 latency tripled an hour ago. Without metrics, a
deployment with no APM has no answer to "is it slow?" other than opening it.

## Configure

```ts
// config/metrics.ts
import { defineConfig, drivers } from "@c9up/parsec"
import env from "#start/env.js"

export default defineConfig({
  default: env.get("METRICS_EXPORTER", "prometheus"),

  exporters: {
    prometheus: drivers.prometheus({ maxSeries: 1000 }),
    noop: drivers.noop(),
  },
})
```

```ts
// reamrc.ts
providers: [() => import("@c9up/parsec/provider")]

// start/kernel.ts — throughput, latency and error rate for every request
//
// `server.use`, NOT `router.use`: router middleware runs only for MATCHED
// routes, so a request that hit nothing never reaches it — and a 404 sweep,
// the one thing an error-rate chart most needs to show, would be invisible.
import { parsecHttpMiddleware } from "@c9up/parsec/http"
server.use([parsecHttpMiddleware])
```

`ream configure @c9up/parsec` writes all of it.

## Record

```ts
import metrics from "@c9up/parsec/services/main"

metrics.counter({ name: "orders_total", help: "Orders placed." }).increment()

const duration = metrics.histogram({
  name: "checkout_duration_seconds",
  help: "Time to complete a checkout.",
  labelNames: ["outcome"],
})
await duration.time(() => checkout(cart), { outcome: "paid" })
```

Values that are read rather than pushed — a queue depth, a pool size — take a
`collect` callback, run before each scrape (or on each OpenTelemetry
collection). One that throws or hangs keeps its last values and is counted in
`parsec_collect_failures_total`; the rest of the scrape is served as usual.

```ts
metrics.gauge({
  name: "queue_depth",
  help: "Jobs waiting.",
  collect: async (gauge) => gauge.set(await queue.size()),
})
```

`remove(labels)` and `reset()` drop series nothing will update again (a
finished job, a gone tenant) and free their slot under the cardinality cap.
`startTimer()` on a histogram or a gauge returns an `end(labels?)` that records
the elapsed seconds.

`collectDefaultMetrics(metrics)` adds the process baseline — CPU, memory,
event-loop lag, file descriptors, GC, Node version — under prom-client's names,
so existing dashboards read it unchanged. It returns its stop; called again
after a stop, it starts over on the instruments it declared the first time.

Declaring a name twice returns the instrument already there, as long as the
declaration is the same. A different type, label set, help, unit, bucket list
or `collect` callback throws `E_PARSEC_INSTRUMENT_CONFLICT`: kept silently, the
second declaration would never take effect.

`metrics.use("otel")` records to a named exporter instead of the default —
scrape *and* push, if that is what the deployment wants.

Durations are **seconds**, the Prometheus convention. (`@c9up/eclipse` is
milliseconds, because Redis takes milliseconds. Each is native to its layer.)

## Expose

Deliberately not mounted for you. A metrics body names every route the
application has, its traffic shape and its error rate; publishing it is a
decision.

```ts
// start/metrics.ts
import { metricsHandler } from "@c9up/parsec/endpoint"
import metrics from "@c9up/parsec/services/main"

router.get("/__metrics", metricsHandler(metrics, { token: env.get("METRICS_TOKEN") }))
```

A wrong token gets a 404, not a 401 — a 401 confirms the endpoint is there and
invites the next request. The comparison is constant-time.

The handler refuses to build without a token, and with an empty one: an unset
`METRICS_TOKEN` fails the boot instead of opening the endpoint. `ream configure`
generates a random token into `.env`. For a route only your own network can
reach, say so explicitly with `metricsHandler(metrics, { public: true })`.

## Cardinality

The failure mode of a metrics system is not a wrong number, it is a process
that runs out of memory because one label was fed from a request. Parsec makes
that hard on purpose:

- **Labels are declared up front.** An undeclared label raises instead of being
  silently recorded.
- **Each instrument has a series cap** (`maxSeries`, default 1000). Past it, new
  label combinations are refused and counted in
  `parsec_series_dropped_total{metric="..."}` — visible on the dashboard rather
  than invisible until the container dies.
- **The HTTP middleware labels by matched route PATTERN**, never the URL, so
  `/users/1` and `/users/2` are one series and a 404 sweep cannot inflate
  anything. An unmatched request gets the constant `<unmatched>`.
- **Unknown HTTP methods fold into `OTHER`.**

## OpenTelemetry

```ts
import { metrics as otel } from "@opentelemetry/api"

drivers.otel({ meter: otel.getMeter("my-app") })
```

The driver never imports `@opentelemetry/api` — pass your own meter, already
configured with whatever exporter and resource attributes you have set up. An
application that only wants a scrape endpoint installs nothing extra: the
OpenTelemetry packages are optional peers.

## OpenTelemetry tracing

`@c9up/parsec/otel` also starts the OpenTelemetry SDK and traces each HTTP
request:

```ts
// config/otel.ts
import { defineConfig, destinations } from "@c9up/parsec/otel"

export default defineConfig({
  serviceName: "my-app",
  destinations: {
    collector: destinations.otlp({ endpoint: "http://collector:4318" }),
  },
})

// otel.ts, imported on the first line of bin/server.ts
import { init } from "@c9up/parsec/otel/init"
await init(import.meta.dirname)
```

Register `@c9up/parsec/otel/provider` and put
`@c9up/parsec/otel/middleware` first in the server middleware. Each request
gets a SERVER span named after its route, with the status and the user; a
reported 5xx error marks it as failed. `record()`, `setUser()`,
`injectTraceContext()`, `extractTraceContext()` and the `@span` decorator
cover the rest. `OTEL_SDK_DISABLED=true` turns everything off. OTLP headers
(credentials) are never logged. Instrumentations are not bundled: list the
ones you want in `instrumentations`.

## Health checks, for free

ream's health module publishes every check on the `ream.health.check`
diagnostics channel. `ParsecProvider.ready()` subscribes, so
`health_check_duration_seconds` and `health_check_failures_total` appear with
no wiring. Neither package imports the other.

## Testing

```ts
import { fakeMetrics } from "@c9up/parsec/testing"

const { metrics, restore } = fakeMetrics()
afterEach(restore)
expect(await metrics.scrape()).toContain("orders_total 1")
```

## License

MIT
