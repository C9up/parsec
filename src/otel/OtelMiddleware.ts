/**
 * Traces every HTTP request: one SERVER span named `METHOD /route/:pattern`,
 * with `http.route`, the response status and the user.
 *
 *   // start/kernel.ts
 *   server.use([() => import("@c9up/parsec/otel/middleware")])
 *
 * NAPI constraint, named: ream's requests arrive through the native server,
 * not through `node:http`, so the OpenTelemetry HTTP instrumentation never
 * sees them and no span is active when the middleware runs. The middleware
 * therefore opens the server span itself, continuing the caller's trace from
 * the `traceparent` header, and closes it when the response is ready. When
 * something else already opened a span (an outer instrumentation, a test),
 * it only enriches that one, which is what the upstream middleware does.
 * An ignored URL is never traced, outer span or not: upstream drops it in the
 * HTTP instrumentation, before any span exists.
 *
 * Register it first among the SERVER middleware: router middleware never runs
 * for an unmatched request, and every middleware before it would run outside
 * the trace. The route is read once the chain has run, because the server
 * tier runs before the router matches.
 *
 * The method is bounded as the OpenTelemetry HTTP semantic conventions bound
 * it: `http.request.method` is a known method or `_OTHER`, the span of an
 * unknown one is named `HTTP`, and the original goes to
 * `http.request.method_original`, capped. Upstream gets the same from the
 * HTTP instrumentation, and its span name is bounded by Node's parser, which
 * only accepts a fixed set of methods; ream's front end accepts any, so the
 * middleware bounds it itself.
 *
 * The middleware reads the context structurally, so parsec never imports
 * `@c9up/ream`.
 */

import {
	context,
	propagation,
	ROOT_CONTEXT,
	type Span,
	SpanKind,
	SpanStatusCode,
	trace,
} from "@opentelemetry/api";
import { knownMethod } from "../methods.js";
import type {
	OtelHttpConfig,
	OtelUserContextConfig,
	OtelUserContextResult,
} from "./config.js";
import { setUser, TRACER_NAME } from "./helpers.js";
import { HttpUrlFilter } from "./urlFilter.js";

/** The slice of ream's `HttpContext` the middleware reads. */
export interface OtelHttpContext {
	request: {
		method(): string;
		/** The path, without the query string (it can carry secrets). */
		url(): string;
		headers(): Readonly<Record<string, string | string[] | undefined>>;
	};
	route?: { pattern?: string; name?: string };
	response: {
		getStatus(): number;
		getHeader?(name: string): string | undefined;
	};
}

type Next = () => Promise<void> | void;

/** Longest `http.request.method_original` written: a real extension method is far shorter. */
const METHOD_ORIGINAL_MAX = 64;

/** The method as the span carries it, and its name prefix. */
interface SpanMethod {
	/** `http.request.method`: a known method, or `_OTHER`. */
	attribute: string;
	/** The span name prefix: the known method, or `HTTP`. */
	name: string;
	/** `http.request.method_original`, when it differs from the attribute. */
	original?: string;
}

function spanMethod(raw: string): SpanMethod {
	const known = knownMethod(raw);
	const attribute = known ?? "_OTHER";
	return {
		attribute,
		name: known ?? "HTTP",
		...(raw !== attribute && {
			original: raw.slice(0, METHOD_ORIGINAL_MAX),
		}),
	};
}

export interface OtelMiddlewareOptions {
	userContext?: false | OtelUserContextConfig;
	http?: OtelHttpConfig;
}

function stringArray(value: unknown): value is string[] {
	return (
		Array.isArray(value) && value.every((item) => typeof item === "string")
	);
}

/**
 * The user the auth layer put on the context, reduced to what a trace may
 * carry: id, email and roles. Never the whole record — it can hold a password
 * hash or a token.
 */
function authUser(ctx: OtelHttpContext): OtelUserContextResult | undefined {
	const auth: unknown = Reflect.get(ctx, "auth");
	if (typeof auth !== "object" || auth === null) return undefined;
	const user: unknown = Reflect.get(auth, "user");
	if (typeof user !== "object" || user === null) return undefined;
	const id: unknown = Reflect.get(user, "id");
	if (typeof id !== "string" && typeof id !== "number") return undefined;
	const email: unknown = Reflect.get(user, "email");
	const role: unknown = Reflect.get(user, "role");
	const roles: unknown = Reflect.get(user, "roles");
	return {
		id,
		...(typeof email === "string" && { email }),
		...(typeof role === "string" && { role }),
		...(stringArray(roles) && { roles }),
	};
}

export default class OtelMiddleware {
	readonly #userContext: false | OtelUserContextConfig;
	readonly #filter: HttpUrlFilter;

	constructor(options: OtelMiddlewareOptions = {}) {
		this.#userContext = options.userContext ?? {};
		this.#filter = new HttpUrlFilter(options.http);
	}

	async #setUser(ctx: OtelHttpContext, span: Span): Promise<void> {
		const config = this.#userContext;
		if (config === false || config.enabled === false) return;
		if (!config.resolver) {
			const user = authUser(ctx);
			if (user) setUser(user);
			return;
		}
		try {
			const resolved = await config.resolver(ctx);
			if (resolved) setUser(resolved);
		} catch (error) {
			// The response is already built: a failing resolver must not turn it
			// into an error. It is recorded on the span instead.
			span.recordException(error instanceof Error ? error : String(error));
		}
	}

	#nameAfterRoute(ctx: OtelHttpContext, span: Span, method: SpanMethod): void {
		const pattern = ctx.route?.pattern;
		if (pattern) {
			span.updateName(`${method.name} ${pattern}`);
			span.setAttribute("http.route", pattern);
		}
		span.setAttribute("ream.route.name", ctx.route?.name ?? "unknown");
	}

	async #enrich(ctx: OtelHttpContext, next: Next, span: Span): Promise<void> {
		const method = spanMethod(ctx.request.method());
		// Known already when registered as router middleware.
		if (ctx.route?.pattern) this.#nameAfterRoute(ctx, span, method);
		await next();
		this.#nameAfterRoute(ctx, span, method);
		const contentType = ctx.response.getHeader?.("content-type");
		if (contentType?.toLowerCase().includes("text/event-stream")) {
			span.setAttribute("http.connection_type", "sse");
		}
		await this.#setUser(ctx, span);
		const status = ctx.response.getStatus();
		span.setAttribute("http.response.status_code", status);
		// A server span is in error for a 5xx only: a 4xx is the client's.
		if (status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
	}

	async handle(ctx: OtelHttpContext, next: Next): Promise<void> {
		const method = ctx.request.method();
		const path = ctx.request.url();
		// Checked before the active span too: an excluded request must leave a
		// span it does not own untouched.
		if (this.#filter.shouldIgnore({ method, url: path })) {
			await next();
			return;
		}

		const active = trace.getActiveSpan();
		if (active) return this.#enrich(ctx, next, active);

		const parent = propagation.extract(ROOT_CONTEXT, ctx.request.headers());
		const { attribute, name, original } = spanMethod(method);
		const span = trace.getTracer(TRACER_NAME).startSpan(
			name,
			{
				kind: SpanKind.SERVER,
				attributes: {
					"http.request.method": attribute,
					...(original !== undefined && {
						"http.request.method_original": original,
					}),
					"url.path": path,
				},
			},
			parent,
		);
		try {
			await context.with(trace.setSpan(parent, span), () =>
				this.#enrich(ctx, next, span),
			);
		} catch (error) {
			span.recordException(error instanceof Error ? error : String(error));
			span.setStatus({
				code: SpanStatusCode.ERROR,
				message: error instanceof Error ? error.message : undefined,
			});
			throw error;
		} finally {
			span.end();
		}
	}
}
