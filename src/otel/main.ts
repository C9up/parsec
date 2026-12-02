/**
 * `@c9up/parsec/otel` — everything OpenTelemetry in parsec.
 *
 * - the metrics driver that writes parsec instruments to an OTel meter;
 * - the tracing bootstrap: `defineConfig`, `destinations`, `OtelManager`,
 *   the helpers and the span decorators.
 *
 * Only `@opentelemetry/api` is imported when this module loads. The SDK
 * packages load when `OtelManager.create()` runs, so an application using
 * the driver alone installs nothing more.
 *
 * The init entry, the provider and the middleware have their own subpaths:
 * `@c9up/parsec/otel/init`, `/otel/provider`, `/otel/middleware`.
 */

export {
	OtelDriver,
	type OtelDriverOptions,
	type OtelMeter,
} from "../drivers/OtelDriver.js";
export {
	defineConfig,
	destinations,
	type OtelConfig,
	type OtelDestination,
	type OtelHttpConfig,
	type OtelIncomingRequest,
	type OtelSignal,
	type OtelUserContextConfig,
	type OtelUserContextResult,
	type OtlpCompression,
	type OtlpDestination,
	type OtlpDestinationOptions,
} from "./config.js";
export {
	type SpanAllOptions,
	type SpanOptions,
	span,
	spanAll,
} from "./decorators.js";
export {
	extractTraceContext,
	getCurrentSpan,
	injectTraceContext,
	type OtelUser,
	record,
	recordEvent,
	setAttributes,
	setUser,
	TRACER_NAME,
} from "./helpers.js";
export {
	buildPipelines,
	buildSdkConfiguration,
	type OtelDebugLog,
	OtelManager,
	resolveEndpoint,
	resolveSignals,
} from "./OtelManager.js";
export { DEFAULT_IGNORED_URLS, HttpUrlFilter } from "./urlFilter.js";
