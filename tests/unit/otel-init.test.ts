import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SpanKind, trace } from "@opentelemetry/api";
import {
	InMemorySpanExporter,
	SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace";
import { afterEach, describe, expect, it, vi } from "vitest";
import { errors } from "../../src/index.js";
import { init, isSdkDisabled } from "../../src/otel/init.js";

const fixtures = join(import.meta.dirname, "../fixtures");

afterEach(() => {
	vi.unstubAllEnvs();
});

function fixtureSpans(): {
	exporter: InMemorySpanExporter;
	processor: SimpleSpanProcessor;
} {
	const slot: unknown = Reflect.get(
		globalThis,
		Symbol.for("parsec.test.otel-fixture"),
	);
	if (typeof slot !== "object" || slot === null) throw new Error("no fixture");
	const exporter: unknown = Reflect.get(slot, "exporter");
	const processor: unknown = Reflect.get(slot, "processor");
	if (
		!(exporter instanceof InMemorySpanExporter) ||
		!(processor instanceof SimpleSpanProcessor)
	) {
		throw new Error("fixture slot has the wrong shape");
	}
	return { exporter, processor };
}

describe("OTEL_SDK_DISABLED", () => {
	it("reads true in any case and with spaces, nothing else", () => {
		expect(isSdkDisabled({ OTEL_SDK_DISABLED: "true" })).toBe(true);
		expect(isSdkDisabled({ OTEL_SDK_DISABLED: " TRUE " })).toBe(true);
		expect(isSdkDisabled({ OTEL_SDK_DISABLED: "false" })).toBe(false);
		expect(isSdkDisabled({ OTEL_SDK_DISABLED: "1" })).toBe(false);
		expect(isSdkDisabled({})).toBe(false);
	});

	it("stops init before it reads any config", async () => {
		vi.stubEnv("OTEL_SDK_DISABLED", "True");
		// The directory does not exist: reading the config would throw.
		await expect(init(join(fixtures, "does-not-exist"))).resolves.toBeNull();
	});
});

describe("init", () => {
	it("names a missing config file, with the cause", async () => {
		const empty = await mkdtemp(join(tmpdir(), "parsec-otel-"));
		try {
			const failure = init(empty);
			await expect(failure).rejects.toBeInstanceOf(errors.E_PARSEC_OTEL_CONFIG);
			await expect(failure).rejects.toMatchObject({
				code: "E_PARSEC_OTEL_CONFIG",
				message: expect.stringContaining(join(empty, "config/otel.js")),
				cause: expect.anything(),
			});
		} finally {
			await rm(empty, { recursive: true, force: true });
		}
	});

	it("refuses a config file that exports no object", async () => {
		await expect(init(join(fixtures, "otel-invalid"))).rejects.toMatchObject({
			code: "E_PARSEC_OTEL_CONFIG_INVALID",
		});
	});

	it("loads the app config, starts the SDK and its instrumentations", async () => {
		vi.stubEnv("OTEL_METRICS_EXPORTER", "none");
		vi.stubEnv("OTEL_LOGS_EXPORTER", "none");
		const manager = await init(join(fixtures, "otel-app"));
		if (!manager) throw new Error("manager expected");
		try {
			expect(manager.serviceName).toBe("fixture-app");
			const { exporter, processor } = fixtureSpans();

			// The HTTP instrumentation patches `http` when it is required.
			const http: typeof import("node:http") = createRequire(import.meta.url)(
				"node:http",
			);
			const server = http.createServer((_request, response) => {
				response.end("pong");
			});
			await new Promise<void>((resolve) =>
				server.listen(0, "127.0.0.1", resolve),
			);
			const address = server.address();
			if (typeof address !== "object" || address === null) {
				throw new Error("no port");
			}
			await new Promise<void>((resolve, reject) => {
				http
					.get(`http://127.0.0.1:${address.port}/ping`, (response) => {
						response.resume();
						response.on("end", resolve);
					})
					.on("error", reject);
			});
			await new Promise((resolve) => server.close(resolve));
			await processor.forceFlush();

			const spans = exporter.getFinishedSpans();
			const kinds = spans.map((span) => span.kind);
			expect(kinds).toContain(SpanKind.CLIENT);
			expect(kinds).toContain(SpanKind.SERVER);
			expect(spans[0]?.resource.attributes["service.name"]).toBe("fixture-app");
		} finally {
			await manager.shutdown();
			trace.disable();
		}
	});
});
