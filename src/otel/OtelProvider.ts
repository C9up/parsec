/**
 * OtelProvider — the OpenTelemetry side of parsec inside a ream application.
 *
 *   // reamrc.ts
 *   providers: [() => import("@c9up/parsec/otel/provider")]
 *
 * It does three things:
 * - binds {@link OtelMiddleware} with the `userContext` and `http` settings
 *   of `config/otel.ts`, so `() => import("@c9up/parsec/otel/middleware")`
 *   resolves configured;
 * - hooks the HTTP exception handler's `report`, so an error a request raises
 *   is recorded on the request's span, which gets the ERROR status;
 * - flushes and stops the SDK at shutdown.
 *
 * The SDK itself is NOT started here: it must run before the application
 * imports what it instruments. That is the init entry's job
 * (`@c9up/parsec/otel/init`).
 */

import { SpanStatusCode } from "@opentelemetry/api";
import { isOtelConfig, type OtelConfig } from "./config.js";
import { getCurrentSpan } from "./helpers.js";
import { OtelManager } from "./OtelManager.js";
import OtelMiddleware from "./OtelMiddleware.js";

interface OtelContainer {
	singleton(token: unknown, factory: () => unknown): void;
}
interface OtelConfigStore {
	get(key: string): unknown;
}
export interface OtelAppContext {
	container: OtelContainer;
	config: OtelConfigStore;
}

type Report = (this: unknown, error: unknown, ctx: unknown) => unknown;

/** A class with a `report(error, ctx)` method and a `macro()` to replace it. */
export interface ReportingHandlerClass {
	prototype: object;
	macro(name: string, fn: Report): void;
}

const HOOKED = Symbol.for("@c9up/parsec/otel.report-hooked");

function isReport(value: unknown): value is Report {
	return typeof value === "function";
}

/** An error that carries a 4xx status: the client's fault, not the server's. */
function isClientError(error: Error): boolean {
	const status: unknown = Reflect.get(error, "status");
	return typeof status === "number" && status >= 400 && status < 500;
}

/**
 * Wrap `report` so the error lands on the active span first. Idempotent: a
 * second call (an application booted twice in one process) does not record
 * every error twice.
 *
 * NAMED DEVIATION (BETTER): the upstream hook gives the span the ERROR status
 * for every reported error, a 404 or a 422 included. Here an error carrying a
 * 4xx status is still recorded as an exception event, but the status stays
 * unset: the OpenTelemetry HTTP conventions keep 4xx out of a server span's
 * error status, and error-rate alerts would otherwise fire on bad clients.
 */
export function instrumentExceptionHandler(
	handlerClass: ReportingHandlerClass,
): void {
	const original: unknown = Reflect.get(handlerClass.prototype, "report");
	if (!isReport(original)) return;
	if (Reflect.get(original, HOOKED) === true) return;
	const report: Report = function (this: unknown, error, ctx) {
		const span = getCurrentSpan();
		if (span && error instanceof Error) {
			span.recordException(error);
			if (!isClientError(error)) {
				span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
			}
		}
		return original.call(this, error, ctx);
	};
	Reflect.set(report, HOOKED, true);
	handlerClass.macro("report", report);
}

function isReportingHandlerClass(
	value: unknown,
): value is ReportingHandlerClass {
	return (
		typeof value === "function" &&
		typeof Reflect.get(value, "macro") === "function" &&
		typeof Reflect.get(value, "prototype") === "object"
	);
}

export default class OtelProvider {
	constructor(protected app: OtelAppContext) {}

	#config(): OtelConfig {
		const raw = this.app.config.get("otel");
		return isOtelConfig(raw) ? raw : {};
	}

	register(): void {
		this.app.container.singleton(OtelMiddleware, () => {
			const config = this.#config();
			return new OtelMiddleware({
				userContext: config.userContext,
				http: config.http,
			});
		});
	}

	/**
	 * Hook the exception handler. In `boot` rather than `register`: ream's
	 * `register` is synchronous, and the handler class is reached with an
	 * `import()` so parsec carries no static dependency on `@c9up/ream`.
	 */
	async boot(): Promise<void> {
		const ream: unknown = await import("@c9up/ream");
		const handlerClass =
			typeof ream === "object" && ream !== null
				? Reflect.get(ream, "ExceptionHandler")
				: undefined;
		if (isReportingHandlerClass(handlerClass)) {
			instrumentExceptionHandler(handlerClass);
		}
	}

	/** Flush the spans still pending and stop the SDK. */
	async shutdown(): Promise<void> {
		await OtelManager.getInstance()?.shutdown();
	}
}
