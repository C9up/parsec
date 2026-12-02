import { createServer, type IncomingHttpHeaders } from "node:http";
import { trace } from "@opentelemetry/api";
import {
	InMemorySpanExporter,
	ParentBasedSampler,
	SimpleSpanProcessor,
	TracerProvider,
} from "@opentelemetry/sdk-trace";
import { afterEach, describe, expect, it, vi } from "vitest";
import { errors } from "../../src/index.js";
import {
	defineConfig,
	destinations,
	isOtelConfig,
	isOtelEnabled,
	resolveServiceInfo,
} from "../../src/otel/config.js";
import {
	buildPipelines,
	buildSdkConfiguration,
	loadPeer,
	OtelManager,
	resolveEndpoint,
	resolveSignals,
} from "../../src/otel/OtelManager.js";

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("defineConfig and destinations", () => {
	it("keeps the config as written", () => {
		const config = { serviceName: "shop", samplingRatio: 0.5 };
		expect(defineConfig(config)).toBe(config);
	});

	it("defaults an OTLP destination to enabled, every signal", () => {
		expect(destinations.otlp()).toEqual({
			type: "otlp",
			enabled: true,
			signals: "all",
		});
		expect(
			destinations.otlp({
				endpoint: "https://collector:4318",
				enabled: false,
				signals: ["traces"],
			}),
		).toEqual({
			type: "otlp",
			endpoint: "https://collector:4318",
			enabled: false,
			signals: ["traces"],
		});
	});

	it("tells a config object from anything else", () => {
		expect(isOtelConfig({})).toBe(true);
		expect(isOtelConfig(null)).toBe(false);
		expect(isOtelConfig([])).toBe(false);
		expect(isOtelConfig("otel")).toBe(false);
	});
});

describe("enabling and service identity", () => {
	it("is off under NODE_ENV=test unless the config says otherwise", () => {
		vi.stubEnv("NODE_ENV", "test");
		expect(isOtelEnabled({})).toBe(false);
		expect(isOtelEnabled({ enabled: true })).toBe(true);
		expect(OtelManager.isEnabled({ enabled: true })).toBe(true);
		vi.stubEnv("NODE_ENV", "production");
		expect(isOtelEnabled({})).toBe(true);
		expect(isOtelEnabled({ enabled: false })).toBe(false);
	});

	it("reads the service from the config, then the environment", () => {
		vi.stubEnv("OTEL_SERVICE_NAME", "");
		vi.stubEnv("APP_NAME", "");
		vi.stubEnv("APP_VERSION", "");
		vi.stubEnv("APP_ENV", "");
		expect(resolveServiceInfo({})).toEqual({
			serviceName: "unknown_service",
			serviceVersion: "0.0.0",
			environment: "development",
		});
		vi.stubEnv("APP_NAME", "from-app");
		vi.stubEnv("APP_VERSION", "1.2.3");
		vi.stubEnv("APP_ENV", "staging");
		expect(resolveServiceInfo({}).serviceName).toBe("from-app");
		vi.stubEnv("OTEL_SERVICE_NAME", "from-otel");
		expect(resolveServiceInfo({})).toEqual({
			serviceName: "from-otel",
			serviceVersion: "1.2.3",
			environment: "staging",
		});
		expect(
			resolveServiceInfo({
				serviceName: "cfg",
				serviceVersion: "9",
				environment: "prod",
			}),
		).toEqual({ serviceName: "cfg", serviceVersion: "9", environment: "prod" });
	});
});

describe("destination wiring", () => {
	it("resolves signals and per-signal endpoints", () => {
		expect([...resolveSignals(destinations.otlp())]).toEqual([
			"traces",
			"metrics",
			"logs",
		]);
		const destination = destinations.otlp({
			endpoint: "https://collector:4318/",
			endpoints: { logs: "https://logs.example/ingest" },
		});
		expect(resolveEndpoint(destination, "traces")).toBe(
			"https://collector:4318/v1/traces",
		);
		expect(resolveEndpoint(destination, "logs")).toBe(
			"https://logs.example/ingest",
		);
		expect(resolveEndpoint(destinations.otlp(), "metrics")).toBeUndefined();
	});

	it("builds one pipeline per signal and skips disabled destinations", async () => {
		const pipelines = await buildPipelines(
			{
				main: destinations.otlp({
					endpoint: "http://127.0.0.1:1",
					timeoutMillis: 500,
					concurrencyLimit: 2,
					maxExportBatchSize: 10,
					scheduledDelayMillis: 100,
					exportTimeoutMillis: 500,
					maxQueueSize: 50,
					metricExportIntervalMillis: 60_000,
					metricExportTimeoutMillis: 1_000,
				}),
				tracesOnly: destinations.otlp({ signals: ["traces"] }),
				off: destinations.otlp({ enabled: false }),
			},
			() => {},
		);
		expect(pipelines.spanProcessors).toHaveLength(2);
		expect(pipelines.metricReaders).toHaveLength(1);
		expect(pipelines.logRecordProcessors).toHaveLength(1);
		await Promise.all([
			...(pipelines.spanProcessors ?? []).map((processor) =>
				processor.shutdown(),
			),
			...(pipelines.metricReaders ?? []).map((reader) => reader.shutdown()),
			...(pipelines.logRecordProcessors ?? []).map((processor) =>
				processor.shutdown(),
			),
		]);
		expect(await buildPipelines(undefined, () => {})).toEqual({});
	});

	it("never logs the destination headers", async () => {
		const lines: string[] = [];
		const pipelines = await buildPipelines(
			{
				honeycomb: destinations.otlp({
					name: "honeycomb",
					endpoint: "http://127.0.0.1:1",
					headers: { "x-honeycomb-team": "TOP-SECRET-KEY" },
					signals: ["traces"],
				}),
			},
			(message, ...values) => lines.push([message, ...values].join(" ")),
		);
		await pipelines.spanProcessors?.[0]?.shutdown();
		expect(lines).toEqual([
			'configured destination "%s" for signals: %s honeycomb traces',
		]);
		expect(lines.join("\n")).not.toContain("TOP-SECRET-KEY");
	});

	it("exports spans over OTLP/HTTP with the destination headers", async () => {
		const received: { url?: string; headers: IncomingHttpHeaders }[] = [];
		const server = createServer((request, response) => {
			received.push({ url: request.url, headers: request.headers });
			request.resume();
			request.on("end", () => {
				response.writeHead(200, { "content-type": "application/json" });
				response.end("{}");
			});
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		const address = server.address();
		if (typeof address !== "object" || address === null) {
			throw new Error("no port");
		}
		const { port } = address;
		try {
			const pipelines = await buildPipelines(
				{
					collector: destinations.otlp({
						endpoint: `http://127.0.0.1:${port}`,
						headers: { authorization: "Bearer collector-token" },
						signals: ["traces"],
					}),
				},
				() => {},
			);
			const provider = new TracerProvider({
				spanProcessors: pipelines.spanProcessors ?? [],
			});
			provider.getTracer("test").startSpan("exported").end();
			await provider.forceFlush();
			await provider.shutdown();
			expect(received).toHaveLength(1);
			expect(received[0]?.url).toBe("/v1/traces");
			expect(received[0]?.headers.authorization).toBe("Bearer collector-token");
		} finally {
			await new Promise((resolve) => server.close(resolve));
		}
	});
});

describe("SDK configuration", () => {
	it("describes the service on the resource and keeps defaults", async () => {
		vi.stubEnv("HOSTNAME", "pod-7");
		vi.stubEnv("OTEL_NODE_RESOURCE_DETECTORS", "");
		const sdk = await buildSdkConfiguration(
			{
				serviceName: "shop",
				serviceVersion: "2.0.0",
				environment: "production",
				resourceAttributes: { team: "checkout" },
			},
			() => {},
		);
		expect(sdk.resource?.attributes).toMatchObject({
			"service.name": "shop",
			"service.version": "2.0.0",
			"deployment.environment.name": "production",
			"service.instance.id": "pod-7",
			team: "checkout",
		});
		expect(sdk.serviceName).toBe("shop");
		expect(sdk.instrumentations).toEqual([]);
		expect(sdk.resourceDetectors).toHaveLength(4);
		expect(sdk.sampler).toBeUndefined();
		expect(sdk.spanProcessors).toBeUndefined();
	});

	it("leaves detectors to OTEL_NODE_RESOURCE_DETECTORS when it is set", async () => {
		vi.stubEnv("OTEL_NODE_RESOURCE_DETECTORS", "env");
		const sdk = await buildSdkConfiguration({}, () => {});
		expect(sdk.resourceDetectors).toBeUndefined();
	});

	it("samples by ratio, clamped, and respects the parent decision", async () => {
		const sdk = await buildSdkConfiguration({ samplingRatio: 7 }, () => {});
		expect(sdk.sampler).toBeInstanceOf(ParentBasedSampler);
		expect(sdk.sampler?.toString()).toContain("TraceIdRatioBased{1}");
	});

	it("keeps a trace exporter next to the destinations and adds debug output", async () => {
		const traceExporter = new InMemorySpanExporter();
		const sdk = await buildSdkConfiguration(
			{
				debug: true,
				traceExporter,
				destinations: {
					c: destinations.otlp({
						endpoint: "http://127.0.0.1:1",
						signals: ["traces"],
					}),
				},
			},
			() => {},
		);
		expect(sdk.traceExporter).toBe(traceExporter);
		// wrapped exporter, debug console, destination
		expect(sdk.spanProcessors).toHaveLength(3);
		await Promise.all(
			(sdk.spanProcessors ?? []).map((processor) => processor.shutdown()),
		);
	});
});

describe("OtelManager", () => {
	it("answers null when OpenTelemetry is disabled", async () => {
		vi.stubEnv("NODE_ENV", "test");
		expect(await OtelManager.create({})).toBeNull();
		expect(await OtelManager.create({ enabled: false })).toBeNull();
	});

	it("starts the SDK as the global tracer provider and stops it", async () => {
		// No default OTLP readers from the environment: nothing listens here.
		vi.stubEnv("OTEL_METRICS_EXPORTER", "none");
		vi.stubEnv("OTEL_LOGS_EXPORTER", "none");
		const exporter = new InMemorySpanExporter();
		const processor = new SimpleSpanProcessor({ exporter });
		const manager = await OtelManager.create({
			enabled: true,
			serviceName: "managed",
			spanProcessors: [processor],
		});
		if (!manager) throw new Error("manager expected");
		expect(OtelManager.getInstance()).toBe(manager);
		expect(manager.serviceName).toBe("managed");
		manager.start();
		trace.getTracer("t").startSpan("through-the-sdk").end();
		// The export waits for the asynchronous resource detectors.
		await processor.forceFlush();
		expect(exporter.getFinishedSpans().map((span) => span.name)).toEqual([
			"through-the-sdk",
		]);
		await manager.shutdown();
		expect(OtelManager.getInstance()).toBeNull();
		trace.disable();
	});
});

describe("optional peers", () => {
	it("names a missing peer", async () => {
		const specifier: string = "@opentelemetry/not-installed";
		const missing = loadPeer(specifier, () => import(specifier));
		await expect(missing).rejects.toBeInstanceOf(
			errors.E_PARSEC_OTEL_MISSING_PEER,
		);
		await expect(missing).rejects.toMatchObject({
			code: "E_PARSEC_OTEL_MISSING_PEER",
			message: expect.stringContaining("@opentelemetry/not-installed"),
		});
	});

	it("rethrows any other failure unchanged", async () => {
		const broken = new Error("syntax error in the peer");
		await expect(
			loadPeer("@opentelemetry/sdk-node", () => Promise.reject(broken)),
		).rejects.toBe(broken);
		await expect(
			loadPeer("x", () => Promise.reject("not an object")),
		).rejects.toBe("not an object");
	});
});
