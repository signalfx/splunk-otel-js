> The official Splunk documentation for this page is [Configure the Splunk Distribution of OTel JS](https://quickdraw.splunk.com/redirect/?product=Observability&version=current&location=nodejs.application.config).
>
> For instructions on how to contribute to the docs, see [CONTRIBUTING.md](../CONTRIBUTING.md#documentation).

# Advanced Configuration

Call `start()` once at application startup. When stopping telemetry explicitly, use `await stop()` so pending exports can finish.

To configure the Splunk Distribution of OpenTelemetry JS, you can use a combination of environment variables and arguments passed to the `start()` function:

- Environment variables

   For example: `export OTEL_SERVICE_NAME='test-service'`

- Arguments passed to the `start()` function

   For example: `start({ serviceName: 'my-node-service', });`

> `start()` arguments take precedence over the corresponding environment variables.

Configuration for each of the supported signals(Metrics, Profiling, and Tracing) is set with additional properties on the configuration object:

```javascript
start({
  // general options like `serviceName` and `endpoint`
  metrics: {
    // configuration passed to metrics signal
  },
  profiling: {
    // configuration passed to profiling signal
  },
  tracing: {
    // configuration passed to tracing signal
  },
});
```

Instead of passing an object, boolean is also an valid for turning on the signals that are not enabled by default using the default configuration:

```javascript
start({
  // general options like `serviceName` and `endpoint`
  metrics: true, // turn metrics on with default options
  profiling: true, // turn profiling on with default options
});
```

`start()` turns on all stable [signals](https://github.com/open-telemetry/opentelemetry-specification/blob/70fecd2dcba505b3ac3a7cb1851f947047743d24/specification/glossary.md#signals) with one call, which means the list will change over time.

## List of settings

This distribution supports all the configuration options supported by the components it uses with the defaults specified by the [OTel Specification](https://github.com/open-telemetry/opentelemetry-specification/blob/main/specification/configuration/sdk-environment-variables.md).

### Tracing

| Environment variable<br>``start()`` argument             | Default value           | Support | Notes
| --------------------------------------------------------------- | ----------------------- | ------- | ---
| `OTEL_ATTRIBUTE_COUNT_LIMIT`                                    |                         | Stable  | Fallback for `OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT`.
| `OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT`                             | `12000`\*               | Stable  | Fallback for `OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT`.
| `OTEL_EVENT_ATTRIBUTE_COUNT_LIMIT`                              | `128`                   | Stable  | Maximum attributes per span event.
| `OTEL_LINK_ATTRIBUTE_COUNT_LIMIT`                               | `128`                   | Stable  | Maximum attributes per span link.
| `OTEL_EXPORTER_OTLP_ENDPOINT`<br>`endpoint`                     | `http://localhost:4318` | Stable  | The OTLP endpoint to export to.
| `OTEL_LOG_LEVEL`                                                |                         | Stable  | Log level to use in diagnostics logging.
| `OTEL_PROPAGATORS`<br>`tracing.propagators`                     | `tracecontext,baggage`  | Stable  | Comma-delimited list of propagators to use. Valid keys: `baggage`, `tracecontext`, `b3multi`, `b3`.
| `OTEL_RESOURCE_ATTRIBUTES`                                      |                         | Stable  | Comma-separated list of resource attributes added to every reported span. <details><summary>Example</summary>`key1=val1,key2=val2`</details>
| `OTEL_SERVICE_NAME`<br>`serviceName`                            | `unnamed-node-service`  | Stable  | The service name of this Node service.
| `OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT`                               | `128`                   | Stable  | Maximum allowed span attribute count.
| `OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT`                        | `12000`\*               | Stable  | Maximum allowed span attribute value size.
| `OTEL_SPAN_EVENT_COUNT_LIMIT`                                   | `128`                   | Stable  |
| `OTEL_SPAN_LINK_COUNT_LIMIT`                                    | `1000`\*                | Stable  |
| `OTEL_TRACES_EXPORTER`<br>`tracing.spanExporterFactory`         | `otlp`                  | Stable  | Chooses the trace exporters. Shortcut for setting `spanExporterFactory`. Comma-delimited list of exporters. Currently supported values: `otlp`, `console`, `none`.
| `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL`                            | `http/protobuf`         | Stable  | Trace exporter protocol. Use `http/protobuf`.
| `OTEL_TRACES_SAMPLER_ARG`                                       |                         | Stable  | String value to be used as the sampler argument. Only be used if OTEL_TRACES_SAMPLER is set.
| `SPLUNK_ACCESS_TOKEN`<br>`accessToken`                          |                         | Stable  | The optional access token for exporting signal data directly to SignalFx API.
| `SPLUNK_REALM`<br>`realm`                                       |                         | Stable  | The name of your organization's realm, for example, ``us0``. When you set the realm, telemetry is sent directly to the ingest endpoint of Splunk Observability Cloud, bypassing the Splunk OpenTelemetry Collector. Overridden by settings that define a complete endpoint URL, like `OTEL_EXPORTER_OTLP_ENDPOINT`.
| `SPLUNK_TRACE_RESPONSE_HEADER_ENABLED`<br>`tracing.serverTimingEnabled` | `true`          | Stable  | Enable injection of `Server-Timing` header to HTTP responses.
| `SPLUNK_REDIS_INCLUDE_COMMAND_ARGS`                             | `false`                 | Stable  | Will include the full redis query in `db.query.text` span attribute when using `redis` instrumentation.

\*: Overwritten default value

Each field supplied in `tracing.tracerConfig.spanLimits` overrides the corresponding configured limit.

#### Sampling configuration

| Environment variable  | Default value | Support | Notes
| --------------------- | ------------- | ------- | -----
| `OTEL_TRACES_SAMPLER` | `always_on`   | Stable  | Sampler to be used for traces. See [Sampling](https://github.com/open-telemetry/opentelemetry-specification/blob/main/specification/trace/sdk.md#sampling)

Splunk Distribution of OpenTelemetry JS supports all standard samplers as provided by
[OpenTelemetry JS SDK](https://github.com/open-telemetry/opentelemetry-js/tree/main/packages/sdk-trace#built-in-samplers).
In addition, the distribution adds the following samplers:

### `rules`
This sampler allows to ignore individual endpoints and drop all traces that originate from them.
It applies only to spans with `SERVER` kind.

For example, the following configuration results in all requests to `/healthcheck` to be excluded from monitoring:

```shell
export OTEL_TRACES_SAMPLER=rules
export OTEL_TRACES_SAMPLER_ARG=drop=/healthcheck;fallback=parentbased_always_on
```
All requests to downstream services that happen as a consequence of calling an excluded endpoint are also excluded.

The value of `OTEL_TRACES_SAMPLER_ARG` is interpreted as a semicolon-separated list of rules.
The following types of rules are supported:

- `drop=<value>`: The sampler drops a span if its `url.path` attribute has a substring equal to the provided value.
  You can provide as many `drop` rules as you want.
- `fallback=sampler`: Fallback sampler used if no `drop` rule matched a given span.
  Supported fallback samplers are `always_on` and `parentbased_always_on`.
  Probability samplers such as `traceidratio` are not supported.

> If several `fallback` rules are provided, only the last one will be in effect.

If `OTEL_TRACES_SAMPLER_ARG` is not provided or has en empty value, no `drop` rules are configured and `always_on` sampler is as default.

#### Additional `tracing` config options in `start()`

The following config options can be set by passing them as tracing arguments to `start()`.

- `tracing.resourceFactory`: A function that is invoked with the default resource detected from the environment. Can be used to change the detected attributes or return a completely new resource.

- `tracing.spanExporterFactory`: A function that accepts the tracing options. Returns a new instance of SpanExporter. When set, this function is used to create a new exporter and the returned exporter will be used in the pipeline.

- `tracing.spanProcessorFactory` returns a span processor or an array of processors. It can call `options.spanExporterFactory(options)` to create the configured exporter. Supplying `tracing.tracerConfig.spanProcessors` directly takes precedence over this factory. Snapshot profiling adds its own processor when enabled.

- `tracing.propagatorFactory`: A function that returns a new instance of a TextMapPropagator. Defaults to a composite propagator comprised of W3C [Trace Context](https://www.w3.org/TR/trace-context/) and [Baggage](https://w3c.github.io/baggage/) propagators.

- `tracing.instrumentations`: Can be used to enable additional instrumentation packages.

- `tracing.captureHttpRequestUriParams`: Either a list of keys (case-sensitive) of HTTP query parameters to capture or a function that gets invoked with the current span and query parameters to set a custom span attribute. When using the former, parameters are set as span attributes as `http.request.param.${key}`. Attribute keys are normalized at capture time, meaning `.` is replaced with `_` to avoid any attribute namespacing issues.

- `tracing.tracerConfig`: An object that is merged into the default tracer config replacing any existing keys. It's passed to the tracer provider during initialization. This can be used to customize the tracer provider or tracer.

#### Instrumentation specific

* To use the diagnostics-channel HTTP instrumentation, set `OTEL_INSTRUMENTATION_HTTP_ENABLED=false` and `OTEL_INSTRUMENTATION_HTTPDC_ENABLED=true`.
* Fastify accepts ignore-path globs through `OTEL_FASTIFY_IGNORE_PATHS` or the instrumentation's `ignorePaths` option. The programmatic option also accepts a predicate.

### Metrics

| Environment variable<br>``start()`` argument             | Default value           | Support | Notes
| --------------------------------------------------------------- | ----------------------- | ------- | ---
| `OTEL_SERVICE_NAME`<br>`serviceName`                            | `unnamed-node-service`  | Stable  | The service name of this Node service.
| `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`<br>`endpoint`             | `http://localhost:4318` | Stable | The OTLP endpoint to export to.
| `OTEL_METRIC_EXPORT_INTERVAL`<br>`metrics.exportIntervalMillis` | `30000`                 | Stable | The interval, in milliseconds, of metrics collection and exporting.
| `OTEL_METRICS_EXPORTER`<br>`metrics.metricReaderFactory`        | `otlp`                  | Stable  | Chooses the metric exporters. Comma-delimited list of exporters. Currently supported values: `otlp`, `console`, `none`.
| `OTEL_EXPORTER_OTLP_METRICS_PROTOCOL`<br>`metrics.metricReaderFactory` | `http/protobuf`           | Stable  | Metric exporter protocol. Use `http/protobuf`.
| `OTEL_RESOURCE_ATTRIBUTES`                                      |                         | Stable  | The resource attributes to metric data. <details><summary>Environment variable example</summary>`key1=val1,key2=val2`</details>
| `SPLUNK_METRICS_ENABLED`<br>n/a (enabled by calling `start`) | `false`             | Experimental | Sets up the metrics pipeline (global meter provider, exporters).
| n/a<br>`metrics.resourceFactory`                                |                         | Experimental | Callback which allows to filter the default resource or provide a custom one. The function takes one argument of type `Resource` which is the resource pre-filled by the SDK containing the `service.name`, environment, host and process attributes. |
| `SPLUNK_RUNTIME_METRICS_ENABLED`<br>`metrics.runtimeMetricsEnabled` | `true`                 | Experimental | Enable collecting and exporting of runtime metrics.
| `SPLUNK_RUNTIME_METRICS_COLLECTION_INTERVAL`<br>`metrics.runtimeMetricsCollectionIntervalMillis`  | `5000`                 | Experimental | The interval, in milliseconds, during which GC and event loop statistics are collected. After the collection is done, the values become available to the metric exporter.
| `SPLUNK_DEBUG_METRICS_ENABLED`<br>`metrics.debugMetricsEnabled` | `false`                 | Experimental | Enable collection of various internal metrics (e.g. the profiler's internal performance). Only useful when troubleshooting issues and should not be switched on otherwise.

### Logs

The OTLP log exporter reads `OTEL_EXPORTER_OTLP_LOGS_PROTOCOL` first, then `OTEL_EXPORTER_OTLP_PROTOCOL`, and defaults to `http/protobuf`. To keep the JSON encoding used in 4.x, set `OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http/json`.

### Profiling

Continuous and snapshot profilers collect every 30 seconds by default. The SDK
caps the collection interval at 10 minutes.

If your application or a dependency uses `SIGPROF` on Linux or macOS, set
`SPLUNK_PROFILER_CONTEXT_SAMPLER=v8_interrupt` before starting Node.js 24 or
later. Removing the last listener during signal sampling can terminate the
process. [Applications that use SIGPROF](signal-sampling.md#applications-that-use-sigprof)

| Environment variable<br>``start()`` argument           | Default value           | Support | Notes
| --------------------------------------------------------------- | ----------------------- | ------- | ---
| `SPLUNK_PROFILER_ENABLED`                                       | `false`                 | Experimental | Enable continuous profiling.
| `SPLUNK_PROFILER_CONTEXT_SAMPLER`                                | Automatic               | Experimental | Select `compatibility`, `v8_interrupt`, or `signal` for continuous and snapshot profiling. By default, Node.js versions below 24 use `compatibility`. Node.js 24+ uses `signal` on eligible Linux and macOS builds and `v8_interrupt` elsewhere. An unsupported `signal` override falls back to the runtime default. Values are case-insensitive. An invalid value or sampler initialization failure logs an error. The application and tracing continue to start.
| `SPLUNK_PROFILER_MEMORY_ENABLED`<br>`profiling.memoryProfilingEnabled` | `false`          | Experimental | Enable continuous memory profiling.
| `SPLUNK_PROFILER_LOGS_ENDPOINT`<br>`endpoint`                   | `http://localhost:4318` | Experimental | The OTLP logs receiver endpoint used for profiling data.
| `OTEL_SERVICE_NAME`<br>`serviceName`                            | `unnamed-node-service`  | Stable  | Service name of the application.
| `OTEL_RESOURCE_ATTRIBUTES`                                      |                         | Stable  | Comma-separated list of resource attributes. <details><summary>Example</summary>`deployment.environment.name=demo,key2=val2`</details>

### File based configuration

Set `OTEL_CONFIG_FILE` to the path of a regular `.yaml` or `.yml` file. If your deployment sets `OTEL_EXPERIMENTAL_CONFIG_FILE`, rename it to `OTEL_CONFIG_FILE` and keep the same path. This distribution targets OpenTelemetry configuration **1.2** and accepts earlier 1.x files. Quote the version, for example `file_format: "1.2"`. [Upstream schema and examples](https://github.com/open-telemetry/opentelemetry-configuration/tree/v1.2.0)

The OpenTelemetry SDK expands environment references and validates the standard settings. Splunk validates the names and types of settings under `distribution.splunk`. An unknown Splunk key or a value of the wrong type stops startup and identifies the setting. For example, `runtime_metrics.collection_interval` takes a number such as `30000`. A bare `cpu_profiler:` or `callgraphs:` enables CPU or snapshot profiling with its defaults. Add `memory_profiler:` alongside `cpu_profiler:` to collect heap profiles.

This example exports traces, metrics and logs over OTLP/HTTP. Each configured endpoint is a complete URL including the desired path. Omitting a provider disables that signal by default. A bare exporter such as `otlp_http:` selects its defaults. The default HTTP collector is `http://localhost:4318` with the corresponding `/v1/traces`, `/v1/metrics` or `/v1/logs` path.

```yaml
file_format: "1.2"
resource:
  attributes:
    - name: service.name
      value: "${OTEL_SERVICE_NAME:-checkout}"
  attributes_list: ${OTEL_RESOURCE_ATTRIBUTES}
propagator:
  composite:
    - tracecontext:
    - baggage:
tracer_provider:
  processors:
    - batch:
        exporter:
          otlp_http:
            endpoint: ${COLLECTOR_URL:-http://localhost:4318}/v1/traces
meter_provider:
  readers:
    - periodic:
        exporter:
          otlp_http:
logger_provider:
  processors:
    - batch:
        exporter:
          otlp_http:
instrumentation/development:
  general:
    http:
      server:
        request_captured_headers: [content-type]
distribution:
  splunk:
    profiling:
      always_on:
        cpu_profiler:
          sampling_interval: 1000
```

For a complete Splunk example with TLS, sampler settings, metric views, profiling and instrumentation options, see the [annotated configuration](../test/configuration/example-config.yaml).

This distribution supports OTLP/HTTP with protobuf or JSON, console exporters and periodic metric readers. To migrate a YAML file, replace `otlp_grpc` with `otlp_http` and use a full HTTP signal endpoint such as `http://collector:4318/v1/traces`. Some schema settings have no corresponding Node.js implementation, including OTLP request and response size limits, unlimited OTLP export timeouts, attribute value depth limits, metric exemplars and composable metric views. Logger filtering is supported. Per-scope tracer and meter configuration and pull metric readers are unavailable. [Upstream language support](https://github.com/open-telemetry/opentelemetry-configuration/blob/v1.2.0/language-support-status.md)

## Upgrading to 5.x

Import `ConsoleMetricExporter` and `getInstrumentations` from `@splunk/otel`. The legacy `@splunk/otel/lib/instrumentations` path also exports `getInstrumentations`. Node reports `ERR_PACKAGE_PATH_NOT_EXPORTED` for all other `@splunk/otel/lib/...` imports.

### Migrating from signal-specific start and stop functions (no longer available starting from 5.0)

Replace calls to `startMetrics()`, `startProfiling()`, and `startTracing()` with a single `start()` call. Replace `stopTracing()` with `stop()`, which shuts down the signals started by `start()`.

```js
const { start } = require('@splunk/otel');

start({
  // accessToken,
  // endpoint,
  // serviceName,
  tracing: {
    // tracing-specific options here.
  },
  // profiling: true, // enable profiling signal
  // enable metrics signal with specific configuration
  metrics: {
    // exportInterval,
  },
});
```
