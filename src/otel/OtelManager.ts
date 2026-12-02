/**
 * Starts and stops the OpenTelemetry NodeSDK from an {@link OtelConfig}.
 *
 *   const manager = await OtelManager.create(config)
 *   manager?.start()
 *   // later
 *   await manager?.shutdown()
 *
 * The SDK packages are optional peers, loaded here with `import()` rather
 * than at the top of the file: `@c9up/parsec/otel` is also where the metrics
 * driver lives, and an application using only that must not need the SDK.
 * That is why `create()` answers a promise where the upstream one is
 * synchronous (recorded in the deviation register).
 */

import { randomUUID } from "node:crypto";
import { debuglog } from "node:util";
import type { NodeSDK, NodeSDKConfiguration } from "@opentelemetry/sdk-node";
import { E_PARSEC_OTEL_MISSING_PEER } from "../errors.js";
import {
	isOtelEnabled,
	type OtelConfig,
	type OtelDestination,
	type OtelSignal,
	resolveServiceInfo,
} from "./config.js";

const debug = debuglog("parsec:otel");

/** What one debug line receives. Headers never reach it. */
export type OtelDebugLog = (message: string, ...values: unknown[]) => void;

function isModuleNotFound(error: unknown, specifier: string): boolean {
	if (typeof error !== "object" || error === null) return false;
	const code = Reflect.get(error, "code");
	const message = Reflect.get(error, "message");
	return (
		(code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") &&
		typeof message === "string" &&
		message.includes(specifier)
	);
}

/**
 * Import an optional peer, naming it when it is missing. Any other failure
 * (a broken install, a syntax error) is rethrown as it is.
 */
export async function loadPeer<T>(
	specifier: string,
	loader: () => Promise<T>,
): Promise<T> {
	try {
		return await loader();
	} catch (error) {
		if (isModuleNotFound(error, specifier)) {
			throw new E_PARSEC_OTEL_MISSING_PEER([specifier], { cause: error });
		}
		throw error;
	}
}

/** The signals a destination receives. */
export function resolveSignals(destination: OtelDestination): Set<OtelSignal> {
	if (destination.signals === "all") {
		return new Set<OtelSignal>(["traces", "metrics", "logs"]);
	}
	return new Set(destination.signals);
}

/**
 * The URL one signal is exported to: `endpoints[signal]`, else `endpoint`
 * with `/v1/<signal>`, else `undefined` so the exporter applies the
 * `OTEL_EXPORTER_OTLP_*` variables and its own default.
 */
export function resolveEndpoint(
	destination: OtelDestination,
	signal: OtelSignal,
): string | undefined {
	const signalEndpoint = destination.endpoints?.[signal];
	if (signalEndpoint) return signalEndpoint;
	if (destination.endpoint) {
		return `${destination.endpoint.replace(/\/$/, "")}/v1/${signal}`;
	}
	return undefined;
}

type Pipelines = Pick<
	NodeSDKConfiguration,
	"spanProcessors" | "metricReaders" | "logRecordProcessors"
>;

/**
 * One exporter per signal of every enabled destination. Several destinations
 * fan out: each gets its own exporters.
 */
export async function buildPipelines(
	destinations: Record<string, OtelDestination> | undefined,
	log: OtelDebugLog = debug,
): Promise<Pipelines> {
	const spanProcessors: NonNullable<Pipelines["spanProcessors"]> = [];
	const metricReaders: NonNullable<Pipelines["metricReaders"]> = [];
	const logRecordProcessors: NonNullable<Pipelines["logRecordProcessors"]> = [];

	for (const [key, destination] of Object.entries(destinations ?? {})) {
		if (!destination.enabled) continue;
		const signals = resolveSignals(destination);
		// Headers carry the collector's credentials: they go to the exporter
		// and nowhere else. Nothing below prints them.
		const shared = {
			...(destination.headers && { headers: destination.headers }),
			...(destination.timeoutMillis !== undefined && {
				timeoutMillis: destination.timeoutMillis,
			}),
			...(destination.concurrencyLimit !== undefined && {
				concurrencyLimit: destination.concurrencyLimit,
			}),
			...(destination.compression !== undefined && {
				compression: destination.compression,
			}),
		};
		const batch = {
			...(destination.maxExportBatchSize !== undefined && {
				maxExportBatchSize: destination.maxExportBatchSize,
			}),
			...(destination.scheduledDelayMillis !== undefined && {
				scheduledDelayMillis: destination.scheduledDelayMillis,
			}),
			...(destination.exportTimeoutMillis !== undefined && {
				exportTimeoutMillis: destination.exportTimeoutMillis,
			}),
			...(destination.maxQueueSize !== undefined && {
				maxQueueSize: destination.maxQueueSize,
			}),
		};

		if (signals.has("traces")) {
			const { OTLPTraceExporter } = await loadPeer(
				"@opentelemetry/exporter-trace-otlp-http",
				() => import("@opentelemetry/exporter-trace-otlp-http"),
			);
			const { BatchSpanProcessor } = await loadPeer(
				"@opentelemetry/sdk-trace",
				() => import("@opentelemetry/sdk-trace"),
			);
			const url = resolveEndpoint(destination, "traces");
			const exporter = new OTLPTraceExporter({
				...(url && { url }),
				...shared,
			});
			spanProcessors.push(new BatchSpanProcessor({ exporter, ...batch }));
		}
		if (signals.has("metrics")) {
			const { OTLPMetricExporter } = await loadPeer(
				"@opentelemetry/exporter-metrics-otlp-http",
				() => import("@opentelemetry/exporter-metrics-otlp-http"),
			);
			const { PeriodicExportingMetricReader } = await loadPeer(
				"@opentelemetry/sdk-metrics",
				() => import("@opentelemetry/sdk-metrics"),
			);
			const url = resolveEndpoint(destination, "metrics");
			const exporter = new OTLPMetricExporter({
				...(url && { url }),
				...shared,
			});
			metricReaders.push(
				new PeriodicExportingMetricReader({
					exporter,
					...(destination.metricExportIntervalMillis !== undefined && {
						exportIntervalMillis: destination.metricExportIntervalMillis,
					}),
					...(destination.metricExportTimeoutMillis !== undefined && {
						exportTimeoutMillis: destination.metricExportTimeoutMillis,
					}),
				}),
			);
		}
		if (signals.has("logs")) {
			const { OTLPLogExporter } = await loadPeer(
				"@opentelemetry/exporter-logs-otlp-http",
				() => import("@opentelemetry/exporter-logs-otlp-http"),
			);
			const { BatchLogRecordProcessor } = await loadPeer(
				"@opentelemetry/sdk-logs",
				() => import("@opentelemetry/sdk-logs"),
			);
			const url = resolveEndpoint(destination, "logs");
			const exporter = new OTLPLogExporter({ ...(url && { url }), ...shared });
			logRecordProcessors.push(
				new BatchLogRecordProcessor({ exporter, ...batch }),
			);
		}
		log(
			'configured destination "%s" for signals: %s',
			destination.name ?? key,
			[...signals].join(", "),
		);
	}

	return {
		...(spanProcessors.length > 0 && { spanProcessors }),
		...(metricReaders.length > 0 && { metricReaders }),
		...(logRecordProcessors.length > 0 && { logRecordProcessors }),
	};
}

/** The NodeSDK configuration the manager starts. Exported for inspection. */
export async function buildSdkConfiguration(
	config: OtelConfig,
	log: OtelDebugLog = debug,
): Promise<Partial<NodeSDKConfiguration>> {
	const resources = await loadPeer(
		"@opentelemetry/resources",
		() => import("@opentelemetry/resources"),
	);
	const sdkTrace = await loadPeer(
		"@opentelemetry/sdk-trace",
		() => import("@opentelemetry/sdk-trace"),
	);
	const service = resolveServiceInfo(config);
	const pipelines = await buildPipelines(config.destinations, log);

	const resource = resources.resourceFromAttributes({
		"service.name": service.serviceName,
		"service.version": service.serviceVersion,
		"deployment.environment.name": service.environment,
		"service.instance.id": process.env.HOSTNAME || randomUUID(),
		...config.resourceAttributes,
	});

	let sampler = config.sampler;
	if (!sampler && config.samplingRatio !== undefined) {
		const ratio = Math.max(0, Math.min(1, config.samplingRatio));
		sampler = new sdkTrace.ParentBasedSampler({
			root: new sdkTrace.TraceIdRatioBasedSampler(ratio),
		});
	}

	const spanProcessors = [...(config.spanProcessors ?? [])];
	if (config.debug) {
		spanProcessors.push(
			new sdkTrace.SimpleSpanProcessor({
				exporter: new sdkTrace.ConsoleSpanExporter(),
			}),
		);
	}
	// A NodeSDK given span processors ignores `traceExporter`; when only the
	// destinations add processors, the exporter is kept by wrapping it.
	if (
		pipelines.spanProcessors &&
		!config.spanProcessors?.length &&
		config.traceExporter
	) {
		spanProcessors.unshift(
			new sdkTrace.BatchSpanProcessor({ exporter: config.traceExporter }),
		);
	}
	spanProcessors.push(...(pipelines.spanProcessors ?? []));
	const metricReaders = [
		...(config.metricReaders ?? []),
		...(pipelines.metricReaders ?? []),
	];
	const logRecordProcessors = [
		...(config.logRecordProcessors ?? []),
		...(pipelines.logRecordProcessors ?? []),
	];

	// Without `serviceInstanceIdDetector`: detected attributes override ours,
	// and it would replace `service.instance.id` with a new UUID every start.
	const resourceDetectors =
		config.resourceDetectors ??
		(process.env.OTEL_NODE_RESOURCE_DETECTORS
			? undefined
			: [
					resources.processDetector,
					resources.hostDetector,
					resources.osDetector,
					resources.envDetector,
				]);

	return {
		resource,
		serviceName: service.serviceName,
		instrumentations: config.instrumentations ?? [],
		...(sampler && { sampler }),
		...(config.traceExporter && { traceExporter: config.traceExporter }),
		...(config.views && { views: config.views }),
		...(config.spanLimits && { spanLimits: config.spanLimits }),
		...(config.idGenerator && { idGenerator: config.idGenerator }),
		...(spanProcessors.length > 0 && { spanProcessors }),
		...(metricReaders.length > 0 && { metricReaders }),
		...(logRecordProcessors.length > 0 && { logRecordProcessors }),
		...(resourceDetectors && { resourceDetectors }),
	};
}

export class OtelManager {
	static #instance: OtelManager | null = null;

	readonly sdk: NodeSDK;
	readonly serviceName: string;
	readonly serviceVersion: string;
	readonly environment: string;

	private constructor(sdk: NodeSDK, config: OtelConfig) {
		this.sdk = sdk;
		const service = resolveServiceInfo(config);
		this.serviceName = service.serviceName;
		this.serviceVersion = service.serviceVersion;
		this.environment = service.environment;
	}

	/** `enabled`, else off when `NODE_ENV` is `test`. */
	static isEnabled(config: OtelConfig): boolean {
		return isOtelEnabled(config);
	}

	/** Build the manager, or answer `null` when OpenTelemetry is disabled. */
	static async create(config: OtelConfig): Promise<OtelManager | null> {
		if (!isOtelEnabled(config)) return null;
		const { NodeSDK } = await loadPeer(
			"@opentelemetry/sdk-node",
			() => import("@opentelemetry/sdk-node"),
		);
		const sdk = new NodeSDK(await buildSdkConfiguration(config));
		OtelManager.#instance = new OtelManager(sdk, config);
		return OtelManager.#instance;
	}

	/** The manager the last `create()` built, or `null`. */
	static getInstance(): OtelManager | null {
		return OtelManager.#instance;
	}

	start(): void {
		debug(
			'starting otel sdk for service "%s" v%s (%s)',
			this.serviceName,
			this.serviceVersion,
			this.environment,
		);
		this.sdk.start();
	}

	/** Flush what is pending and stop. */
	async shutdown(): Promise<void> {
		debug("shutting down otel sdk");
		await this.sdk.shutdown();
		if (OtelManager.#instance === this) OtelManager.#instance = null;
	}
}
