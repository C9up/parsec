/**
 * OpenTelemetry bootstrap config: `defineConfig` and the `destinations`
 * factories, in the shape the upstream integration gives them.
 *
 *   // config/otel.ts
 *   import { defineConfig, destinations } from "@c9up/parsec/otel"
 *
 *   export default defineConfig({
 *     serviceName: "shop",
 *     destinations: {
 *       collector: destinations.otlp({
 *         endpoint: "https://otlp.example.com",
 *         headers: { authorization: `Bearer ${env.get("OTLP_TOKEN")}` },
 *       }),
 *     },
 *   })
 *
 * The SDK-typed fields are `import type` only: an application that never
 * starts the SDK neither installs nor loads it.
 */

import type { Attributes } from "@opentelemetry/api";
import type { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import type { Instrumentation } from "@opentelemetry/instrumentation";
import type { ResourceDetector } from "@opentelemetry/resources";
import type { LogRecordProcessor } from "@opentelemetry/sdk-logs";
import type { IMetricReader, ViewOptions } from "@opentelemetry/sdk-metrics";
import type {
	IdGenerator,
	Sampler,
	SpanExporter,
	SpanLimits,
	SpanProcessor,
} from "@opentelemetry/sdk-trace";

/** The three OpenTelemetry signals a destination can receive. */
export type OtelSignal = "traces" | "metrics" | "logs";

type OtlpExporterConfig = NonNullable<
	ConstructorParameters<typeof OTLPTraceExporter>[0]
>;

/** Payload compression an OTLP exporter applies, the exporters' own type. */
export type OtlpCompression = OtlpExporterConfig["compression"];

/** What `destinations.otlp()` accepts. */
export interface OtlpDestinationOptions {
	/** Label used in debug output. Defaults to the key in `destinations`. */
	name?: string;
	/** `false` keeps the destination in the file without exporting to it. */
	enabled?: boolean;
	/** `"all"` (the default) or the list of signals sent here. */
	signals?: "all" | OtelSignal[];
	/** Collector base URL; `/v1/<signal>` is appended per signal. */
	endpoint?: string;
	/** Full URL per signal, used before `endpoint`. */
	endpoints?: Partial<Record<OtelSignal, string>>;
	/**
	 * Headers sent with every export, usually the collector's credentials.
	 * Never written to any log or debug output.
	 */
	headers?: Record<string, string>;
	timeoutMillis?: number;
	concurrencyLimit?: number;
	compression?: OtlpCompression;
	/** Batch processor options, for traces and logs. */
	maxExportBatchSize?: number;
	scheduledDelayMillis?: number;
	exportTimeoutMillis?: number;
	maxQueueSize?: number;
	/** Metric reader options. */
	metricExportIntervalMillis?: number;
	metricExportTimeoutMillis?: number;
}

/** A resolved destination, as `destinations.otlp()` returns it. */
export interface OtlpDestination extends OtlpDestinationOptions {
	type: "otlp";
	enabled: boolean;
	signals: "all" | OtelSignal[];
}

export type OtelDestination = OtlpDestination;

/** What a user resolver answers for the current request. */
export interface OtelUserContextResult {
	id: string | number;
	email?: string;
	role?: string;
	[key: string]: unknown;
}

/** Controls how the middleware fills in `user.*` span attributes. */
export interface OtelUserContextConfig<Context = unknown> {
	/** `false` turns the user attributes off. Defaults to `true`. */
	enabled?: boolean;
	/** Replaces the default reading of `ctx.auth.user`. */
	resolver?: (
		ctx: Context,
	) =>
		| OtelUserContextResult
		| null
		| undefined
		| Promise<OtelUserContextResult | null | undefined>;
}

/** The request the URL filter sees. */
export interface OtelIncomingRequest {
	method: string;
	url: string;
}

/** Which incoming requests get no server span. */
export interface OtelHttpConfig {
	/** Paths never traced. Exact match, or a prefix with `/*`. */
	ignoredUrls?: string[];
	/** `false` replaces the default list instead of adding to it. */
	mergeIgnoredUrls?: boolean;
	/** Skip static files and dev-server paths. Defaults to `true`. */
	ignoreStaticFiles?: boolean;
	/** Skip `OPTIONS` requests. Defaults to `true`. */
	ignoreOptionsRequests?: boolean;
	/** Your own test; `true` skips the request. */
	ignoreIncomingRequestHook?: (request: OtelIncomingRequest) => boolean;
}

/**
 * The bootstrap config. The NodeSDK fields at the end are passed to the SDK
 * as they are.
 */
export interface OtelConfig {
	/** Defaults to `true`, and to `false` when `NODE_ENV` is `test`. */
	enabled?: boolean;
	/** Falls back to `OTEL_SERVICE_NAME`, then `APP_NAME`, then `unknown_service`. */
	serviceName?: string;
	/** Falls back to `APP_VERSION`, then `0.0.0`. */
	serviceVersion?: string;
	/** Falls back to `APP_ENV`, then `development`. */
	environment?: string;
	/** Extra resource attributes, added after the service attributes. */
	resourceAttributes?: Attributes;
	/** Head sampling ratio, clamped to 0..1, parent-based. */
	samplingRatio?: number;
	/** Also print every span to the console. */
	debug?: boolean;
	/** Where the signals go. */
	destinations?: Record<string, OtelDestination>;
	/** User attributes set by the middleware. */
	userContext?: false | OtelUserContextConfig;
	/** Requests the middleware leaves untraced. */
	http?: OtelHttpConfig;
	/** Instrumentations the application installs and wants started. */
	instrumentations?: (Instrumentation | Instrumentation[])[];
	sampler?: Sampler;
	spanProcessors?: SpanProcessor[];
	traceExporter?: SpanExporter;
	metricReaders?: IMetricReader[];
	logRecordProcessors?: LogRecordProcessor[];
	views?: ViewOptions[];
	resourceDetectors?: ResourceDetector[];
	spanLimits?: SpanLimits;
	idGenerator?: IdGenerator;
}

/** Returns the config unchanged; it exists for the types. */
export function defineConfig(config: OtelConfig): OtelConfig {
	return config;
}

export const destinations = {
	/** An OTLP/HTTP collector: one exporter per signal it receives. */
	otlp(options: OtlpDestinationOptions = {}): OtlpDestination {
		return {
			type: "otlp",
			...options,
			enabled: options.enabled ?? true,
			signals: options.signals ?? "all",
		};
	},
};

/** Whether the SDK should start: `enabled`, else off under `NODE_ENV=test`. */
export function isOtelEnabled(config: OtelConfig): boolean {
	if (config.enabled !== undefined) return config.enabled;
	return process.env.NODE_ENV !== "test";
}

/** Service identity, read from the config then the environment. */
export function resolveServiceInfo(config: OtelConfig): {
	serviceName: string;
	serviceVersion: string;
	environment: string;
} {
	return {
		serviceName:
			config.serviceName ||
			process.env.OTEL_SERVICE_NAME ||
			process.env.APP_NAME ||
			"unknown_service",
		serviceVersion: config.serviceVersion || process.env.APP_VERSION || "0.0.0",
		environment: config.environment || process.env.APP_ENV || "development",
	};
}

/** Whether a value has the shape `defineConfig()` produces. */
export function isOtelConfig(value: unknown): value is OtelConfig {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
