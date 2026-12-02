/**
 * Tracing helpers. They act on the active span and are safe to call when no
 * SDK is running: the API then hands out non-recording spans and every call
 * is a no-op.
 */

import {
	type Attributes,
	type AttributeValue,
	type Context,
	context,
	propagation,
	type Span,
	SpanStatusCode,
	trace,
} from "@opentelemetry/api";

/** The tracer name parsec's own spans carry. */
export const TRACER_NAME = "@c9up/parsec";

/** The span active in the current async context, if any. */
export function getCurrentSpan(): Span | undefined {
	return trace.getActiveSpan();
}

/** Add attributes to the active span. */
export function setAttributes(attributes: Attributes): void {
	getCurrentSpan()?.setAttributes(attributes);
}

/** Add an event to the active span. */
export function recordEvent(name: string, attributes?: Attributes): void {
	getCurrentSpan()?.addEvent(name, attributes);
}

function messageOf(error: unknown): string | undefined {
	return error instanceof Error ? error.message : undefined;
}

/** Record a failure on a span and close it. */
function fail(span: Span, error: unknown): void {
	if (error instanceof Error) span.recordException(error);
	else span.recordException(String(error));
	span.setStatus({ code: SpanStatusCode.ERROR, message: messageOf(error) });
	span.end();
}

/**
 * Run `callback` inside a new active span named `name`.
 *
 * The span ends when the callback returns, or when its promise settles. A
 * throw or a rejection is recorded on the span, which gets the ERROR status,
 * then rethrown unchanged.
 */
export function record<T>(
	name: string,
	callback: (span: Span) => Promise<T>,
): Promise<T>;
export function record<T>(name: string, callback: (span: Span) => T): T;
export function record(
	name: string,
	callback: (span: Span) => unknown,
): unknown {
	const tracer = trace.getTracer(TRACER_NAME);
	return tracer.startActiveSpan(name, (span) => {
		let result: unknown;
		try {
			result = callback(span);
		} catch (error) {
			fail(span, error);
			throw error;
		}
		if (result instanceof Promise) {
			return result.then(
				(value) => {
					span.end();
					return value;
				},
				(error: unknown) => {
					fail(span, error);
					throw error;
				},
			);
		}
		span.end();
		return result;
	});
}

/** The user attributes {@link setUser} accepts. */
export interface OtelUser {
	id: string | number;
	email?: string;
	role?: string;
	[key: string]: unknown;
}

function isAttributeValue(value: unknown): value is AttributeValue {
	if (
		typeof value === "string" ||
		typeof value === "number" ||
		typeof value === "boolean"
	) {
		return true;
	}
	if (!Array.isArray(value)) return false;
	return value.every(
		(item) =>
			item === null ||
			item === undefined ||
			typeof item === "string" ||
			typeof item === "number" ||
			typeof item === "boolean",
	);
}

/**
 * Set `user.id`, `user.email` and `user.roles` on the active span. Any other
 * key becomes `user.<key>`.
 *
 * Values a span cannot carry (objects, functions) are skipped rather than
 * stringified: an object would put whatever it holds, a password hash
 * included, into the trace.
 */
export function setUser(user: OtelUser): void {
	const span = getCurrentSpan();
	if (!span) return;
	const attributes: Attributes = { "user.id": String(user.id) };
	if (user.email) attributes["user.email"] = user.email;
	if (user.role) attributes["user.roles"] = [user.role];
	for (const [key, value] of Object.entries(user)) {
		if (key === "id" || key === "email" || key === "role") continue;
		if (!isAttributeValue(value)) continue;
		attributes[`user.${key}`] = value;
	}
	span.setAttributes(attributes);
}

/** Write the current trace context into outgoing headers (`traceparent`…). */
export function injectTraceContext(headers: Record<string, string>): void {
	propagation.inject(context.active(), headers);
}

/** Read a trace context from incoming headers. */
export function extractTraceContext(
	headers: Record<string, string | string[] | undefined>,
): Context {
	return propagation.extract(context.active(), headers);
}
