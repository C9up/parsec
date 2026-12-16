import {
	Container,
	createHttpKernel,
	ExceptionHandler,
	type HttpContext,
	MiddlewareRegistry,
	Router,
} from "@c9up/ream";
import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { OtelUserContextConfig } from "../../src/otel/config.js";
import { record } from "../../src/otel/helpers.js";
import OtelMiddleware, {
	type OtelHttpContext,
	type OtelMiddlewareOptions,
} from "../../src/otel/OtelMiddleware.js";
import { instrumentExceptionHandler } from "../../src/otel/OtelProvider.js";
import { installTracing } from "../otel/tracing.js";

const tracing = installTracing();
beforeEach(() => tracing.exporter.reset());
afterAll(() => tracing.uninstall());

/** The handler a real app gets, hooked the way the provider hooks it. */
class AppExceptionHandler extends ExceptionHandler {}
instrumentExceptionHandler(AppExceptionHandler);

/**
 * The middleware through a REAL ream kernel, first in the server tier as the
 * docs say: the route is only known once the router has run, and errors are
 * turned into a response before they leave the chain.
 */
function kernelWith(options: OtelMiddlewareOptions = {}) {
	const router = new Router();
	router
		.get("/users/:id", async (ctx: HttpContext) => {
			ctx.auth.user = { id: "u-1", email: "ada@example.com", roles: ["admin"] };
			ctx.response.send("user");
		})
		.as("users.show");
	router.get("/boom", async () => {
		throw new Error("kaboom");
	});
	router.get("/events", async (ctx: HttpContext) => {
		ctx.response.header("content-type", "text/event-stream");
		ctx.response.send("data: hi\n\n");
	});
	router.get("/health", async (ctx: HttpContext) => {
		ctx.response.send("ok");
	});
	const middleware = new OtelMiddleware(options);
	const kernel = createHttpKernel({
		router,
		middleware: new MiddlewareRegistry(),
		container: new Container(),
		exceptionHandler: new AppExceptionHandler(),
		serverMiddleware: [
			(ctx: HttpContext, next: () => Promise<void>) =>
				middleware.handle(ctx, next),
		],
	});
	return (
		path: string,
		{
			method = "GET",
			query = "",
			headers = {},
		}: {
			method?: string;
			query?: string;
			headers?: Record<string, string>;
		} = {},
	) => kernel({ method, path, query, headers, body: "" });
}

function only() {
	const spans = tracing.spans();
	expect(spans).toHaveLength(1);
	const [first] = spans;
	if (!first) throw new Error("no span");
	return first;
}

describe("OtelMiddleware in a real ream kernel", () => {
	it("opens one SERVER span named after the matched route", async () => {
		const request = kernelWith();
		const response = await request("/users/42", { query: "token=secret" });
		expect(response.status).toBe(200);
		const done = only();
		expect(done.kind).toBe(SpanKind.SERVER);
		expect(done.name).toBe("GET /users/:id");
		expect(done.attributes).toMatchObject({
			"http.request.method": "GET",
			"http.route": "/users/:id",
			"url.path": "/users/42",
			"ream.route.name": "users.show",
			"http.response.status_code": 200,
		});
		expect(JSON.stringify(done.attributes)).not.toContain("secret");
		expect(done.status.code).toBe(SpanStatusCode.UNSET);
	});

	it("puts the authenticated user on the span, nothing more", async () => {
		await kernelWith()("/users/42");
		expect(only().attributes).toMatchObject({
			"user.id": "u-1",
			"user.email": "ada@example.com",
			"user.roles": ["admin"],
		});
	});

	it("continues the caller's trace from the traceparent header", async () => {
		await kernelWith()("/users/1", {
			headers: {
				traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
			},
		});
		const done = only();
		expect(done.spanContext().traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
		expect(done.parentSpanContext?.spanId).toBe("00f067aa0ba902b7");
	});

	it("records a route error on the span through the exception handler", async () => {
		const response = await kernelWith()("/boom");
		expect(response.status).toBe(500);
		const done = only();
		expect(done.name).toBe("GET /boom");
		expect(done.status.code).toBe(SpanStatusCode.ERROR);
		expect(done.attributes["http.response.status_code"]).toBe(500);
		const exceptions = done.events.filter(
			(event) => event.name === "exception",
		);
		expect(exceptions).toHaveLength(1);
		expect(exceptions[0]?.attributes?.["exception.message"]).toBe("kaboom");
	});

	it("keeps a 404 out of the error status but records it, named by method", async () => {
		const response = await kernelWith()("/nowhere");
		expect(response.status).toBe(404);
		const done = only();
		expect(done.name).toBe("GET");
		expect(done.attributes["ream.route.name"]).toBe("unknown");
		expect(done.attributes).not.toHaveProperty("http.route");
		expect(done.status.code).toBe(SpanStatusCode.UNSET);
		expect(done.events.map((event) => event.name)).toEqual(["exception"]);
	});

	it("bounds a client-chosen method in the span name and attributes", async () => {
		const method = `X${"A".repeat(4000)}`;
		const response = await kernelWith()("/nope", { method });
		expect(response.status).toBe(404);
		const done = only();
		// OTel HTTP semantic conventions: unknown methods are `_OTHER`, and the
		// span is then named `HTTP`; the original is kept, capped.
		expect(done.name).toBe("HTTP");
		expect(done.attributes["http.request.method"]).toBe("_OTHER");
		const original = done.attributes["http.request.method_original"];
		expect(typeof original).toBe("string");
		expect(String(original).length).toBeLessThanOrEqual(64);
		expect(method.startsWith(String(original))).toBe(true);
	});

	it("keeps a short extension method as method_original", async () => {
		await kernelWith()("/users/1", { method: "PROPFIND" });
		const done = only();
		expect(done.name).toBe("HTTP");
		expect(done.attributes["http.request.method"]).toBe("_OTHER");
		expect(done.attributes["http.request.method_original"]).toBe("PROPFIND");
	});

	it("writes a known method upper-cased and keeps the original spelling", async () => {
		await kernelWith()("/nope", { method: "get" });
		const done = only();
		expect(done.name).toBe("GET");
		expect(done.attributes["http.request.method"]).toBe("GET");
		expect(done.attributes["http.request.method_original"]).toBe("get");
	});

	it("sets no method_original for a canonical method", async () => {
		await kernelWith()("/users/1");
		expect(only().attributes).not.toHaveProperty(
			"http.request.method_original",
		);
	});

	it("marks a server-sent events response", async () => {
		await kernelWith()("/events");
		expect(only().attributes["http.connection_type"]).toBe("sse");
	});

	it("traces nothing for ignored URLs, static files and preflights", async () => {
		const request = kernelWith({ http: { ignoredUrls: ["/users/*"] } });
		await request("/health");
		await request("/users/1");
		await request("/app.css");
		await request("/users/1", { method: "OPTIONS" });
		expect(tracing.spans()).toHaveLength(0);
	});

	it("traces the defaults again when they are not merged", async () => {
		await kernelWith({ http: { mergeIgnoredUrls: false } })("/health");
		expect(only().name).toBe("GET /health");
	});

	it("asks the ignore hook last", async () => {
		const seen: string[] = [];
		const request = kernelWith({
			http: {
				ignoreIncomingRequestHook: (incoming) => {
					seen.push(`${incoming.method} ${incoming.url}`);
					return incoming.url.startsWith("/users");
				},
			},
		});
		await request("/users/1");
		await request("/boom");
		expect(seen).toEqual(["GET /users/1", "GET /boom"]);
		expect(only().name).toBe("GET /boom");
	});

	it("takes the user from a resolver, or none when disabled", async () => {
		const resolver: OtelUserContextConfig = {
			resolver: () => ({ id: 99, role: "auditor", plan: "pro" }),
		};
		await kernelWith({ userContext: resolver })("/users/1");
		expect(only().attributes).toMatchObject({
			"user.id": "99",
			"user.roles": ["auditor"],
			"user.plan": "pro",
		});

		tracing.exporter.reset();
		await kernelWith({ userContext: false })("/users/1");
		expect(only().attributes).not.toHaveProperty("user.id");

		tracing.exporter.reset();
		await kernelWith({ userContext: { enabled: false } })("/users/1");
		expect(only().attributes).not.toHaveProperty("user.id");
	});

	it("records a failing resolver without failing the response", async () => {
		const response = await kernelWith({
			userContext: {
				resolver: () => {
					throw new Error("resolver down");
				},
			},
		})("/users/1");
		expect(response.status).toBe(200);
		const done = only();
		expect(done.status.code).toBe(SpanStatusCode.UNSET);
		expect(done.events[0]?.attributes?.["exception.message"]).toBe(
			"resolver down",
		);
	});

	it("enriches an already active span instead of opening one", async () => {
		const request = kernelWith();
		await record("outer", () => request("/users/5"));
		const done = only();
		expect(done.name).toBe("GET /users/:id");
		expect(done.kind).toBe(SpanKind.INTERNAL);
		expect(done.attributes["http.route"]).toBe("/users/:id");
	});

	it("leaves an active span untouched for an ignored URL", async () => {
		const request = kernelWith({ http: { ignoredUrls: ["/users/*"] } });
		const response = await record("outer", () => request("/users/5"));
		expect(response.status).toBe(200);
		const done = only();
		expect(done.name).toBe("outer");
		expect(done.attributes).not.toHaveProperty("http.route");
		expect(done.attributes).not.toHaveProperty("ream.route.name");
		expect(done.attributes).not.toHaveProperty("http.response.status_code");
		expect(done.attributes).not.toHaveProperty("user.id");
	});
});

describe("OtelMiddleware on its own", () => {
	function fakeContext(
		overrides: Partial<OtelHttpContext> = {},
	): OtelHttpContext {
		return {
			request: {
				method: () => "POST",
				url: () => "/jobs",
				headers: () => ({}),
			},
			response: { getStatus: () => 200 },
			...overrides,
		};
	}

	it("records an error that escapes the chain and rethrows it", async () => {
		const boom = new Error("escaped");
		await expect(
			new OtelMiddleware().handle(fakeContext(), () => {
				throw boom;
			}),
		).rejects.toBe(boom);
		const done = only();
		expect(done.name).toBe("POST");
		expect(done.status).toEqual({
			code: SpanStatusCode.ERROR,
			message: "escaped",
		});
		expect(done.endTime[0]).toBeGreaterThan(0);
	});

	it("records a thrown non-Error value too", async () => {
		await expect(
			new OtelMiddleware().handle(fakeContext(), () => {
				throw "flat";
			}),
		).rejects.toBe("flat");
		expect(only().events[0]?.attributes?.["exception.message"]).toBe("flat");
	});

	it("names the span early when the route is already matched", async () => {
		const names: string[] = [];
		const ctx = fakeContext({ route: { pattern: "/jobs/:id" } });
		await record("outer", (active) =>
			new OtelMiddleware().handle(ctx, () => {
				const readable: unknown = Reflect.get(active, "name");
				names.push(String(readable));
			}),
		);
		expect(names).toEqual(["POST /jobs/:id"]);
	});

	it("ignores an auth user without a usable id and keeps role/roles", async () => {
		const withAuth = (user: unknown) =>
			Object.assign(fakeContext(), { auth: { user } });
		await new OtelMiddleware().handle(withAuth({ email: "x@y.z" }), () => {});
		await new OtelMiddleware().handle(
			withAuth({ id: 3, role: "owner", roles: ["a", 1] }),
			() => {},
		);
		await new OtelMiddleware().handle(
			Object.assign(fakeContext(), { auth: null }),
			() => {},
		);
		const [noId, numeric, noAuth] = tracing.spans();
		expect(noId?.attributes).not.toHaveProperty("user.id");
		expect(numeric?.attributes).toMatchObject({
			"user.id": "3",
			"user.roles": ["owner"],
		});
		expect(noAuth?.attributes).not.toHaveProperty("user.id");
	});
});
