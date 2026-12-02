import { Container, ExceptionHandler } from "@c9up/ream";
import { SpanStatusCode } from "@opentelemetry/api";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { defineConfig } from "../../src/otel/config.js";
import { record } from "../../src/otel/helpers.js";
import OtelMiddleware from "../../src/otel/OtelMiddleware.js";
import OtelProvider, {
	instrumentExceptionHandler,
} from "../../src/otel/OtelProvider.js";
import { installTracing } from "../otel/tracing.js";

const tracing = installTracing();
beforeEach(() => tracing.exporter.reset());
afterAll(() => tracing.uninstall());

function appWith(otel: unknown) {
	return {
		container: new Container(),
		config: { get: (key: string) => (key === "otel" ? otel : undefined) },
	};
}

/** Call the handler's `report` the way the kernel does, with a bare context. */
async function report(handler: object, error: unknown): Promise<string[]> {
	const logged: string[] = [];
	const ctx = {
		id: "req-1",
		request: { method: () => "GET", url: () => "/x" },
		auth: {},
		logger: {
			error: (message: string) => logged.push(message),
			warn: (message: string) => logged.push(message),
			info: (message: string) => logged.push(message),
		},
	};
	const method: unknown = Reflect.get(handler, "report");
	if (typeof method !== "function") throw new Error("no report method");
	await Reflect.apply(method, handler, [error, ctx]);
	return logged;
}

describe("OtelProvider", () => {
	it("binds the middleware with the user and http settings of config/otel", async () => {
		const resolver = vi.fn(() => ({ id: "from-config" }));
		const app = appWith(
			defineConfig({
				userContext: { resolver },
				http: { ignoredUrls: ["/private"] },
			}),
		);
		new OtelProvider(app).register();
		const middleware = await app.container.make(OtelMiddleware);
		if (!(middleware instanceof OtelMiddleware)) {
			throw new Error("the binding must build the middleware");
		}
		expect(await app.container.make(OtelMiddleware)).toBe(middleware);

		const ctx = (url: string) => ({
			request: {
				method: () => "GET",
				url: () => url,
				headers: () => ({}),
			},
			response: { getStatus: () => 200 },
		});
		await middleware.handle(ctx("/private/a"), () => {});
		await middleware.handle(ctx("/public"), () => {});
		const [only] = tracing.spans();
		expect(tracing.spans()).toHaveLength(1);
		expect(only?.attributes["user.id"]).toBe("from-config");
		expect(resolver).toHaveBeenCalledOnce();
	});

	it("binds a default middleware when there is no otel config", async () => {
		const app = appWith(undefined);
		new OtelProvider(app).register();
		await expect(app.container.make(OtelMiddleware)).resolves.toBeInstanceOf(
			OtelMiddleware,
		);
	});

	it("hooks ream's exception handler at boot, once", async () => {
		const provider = new OtelProvider(appWith({}));
		await provider.boot();
		await provider.boot();
		const handler = new ExceptionHandler();
		let logged: string[] = [];
		await record("request", async () => {
			logged = await report(handler, new Error("db down"));
		});
		// The original report still ran.
		expect(logged).toEqual(["db down"]);
		const [span] = tracing.spans();
		expect(span?.status).toEqual({
			code: SpanStatusCode.ERROR,
			message: "db down",
		});
		expect(
			span?.events.filter((event) => event.name === "exception"),
		).toHaveLength(1);
		await provider.shutdown();
	});
});

describe("instrumentExceptionHandler", () => {
	it("records a client error without the error status", async () => {
		class Handler extends ExceptionHandler {}
		instrumentExceptionHandler(Handler);
		const notFound = Object.assign(new Error("missing"), { status: 404 });
		await record("request", () => report(new Handler(), notFound));
		const [span] = tracing.spans();
		expect(span?.status.code).toBe(SpanStatusCode.UNSET);
		expect(span?.events.map((event) => event.name)).toEqual(["exception"]);
	});

	it("leaves non-Error values and span-less calls to the original", async () => {
		class Handler extends ExceptionHandler {}
		instrumentExceptionHandler(Handler);
		await expect(report(new Handler(), new Error("no span"))).resolves.toEqual([
			"no span",
		]);
		await record("request", () => report(new Handler(), "a string"));
		const [span] = tracing.spans();
		expect(span?.events).toHaveLength(0);
		expect(span?.status.code).toBe(SpanStatusCode.UNSET);
	});

	it("does nothing for a class without a report method", () => {
		const macro = vi.fn();
		instrumentExceptionHandler({ prototype: {}, macro });
		expect(macro).not.toHaveBeenCalled();
	});
});
