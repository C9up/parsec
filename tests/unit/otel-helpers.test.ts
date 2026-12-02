import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { span, spanAll } from "../../src/otel/decorators.js";
import {
	extractTraceContext,
	getCurrentSpan,
	injectTraceContext,
	record,
	recordEvent,
	setAttributes,
	setUser,
	TRACER_NAME,
} from "../../src/otel/helpers.js";
import { installTracing } from "../otel/tracing.js";

const tracing = installTracing();
beforeEach(() => tracing.exporter.reset());
afterAll(() => tracing.uninstall());

function only() {
	const spans = tracing.spans();
	expect(spans).toHaveLength(1);
	const [first] = spans;
	if (!first) throw new Error("no span");
	return first;
}

describe("record", () => {
	it("runs a sync callback in an active span and ends it", () => {
		const result = record("sync.work", (active) => {
			expect(getCurrentSpan()).toBe(active);
			setAttributes({ "work.size": 3 });
			recordEvent("halfway", { step: 1 });
			return 42;
		});
		expect(result).toBe(42);
		const done = only();
		expect(done.name).toBe("sync.work");
		expect(done.instrumentationScope.name).toBe(TRACER_NAME);
		expect(done.attributes["work.size"]).toBe(3);
		expect(done.events.map((event) => event.name)).toEqual(["halfway"]);
		expect(done.status.code).toBe(SpanStatusCode.UNSET);
		expect(getCurrentSpan()).toBeUndefined();
	});

	it("ends the span when the promise resolves, not before", async () => {
		let release: (value: string) => void = () => {};
		const pending = record(
			"async.work",
			() =>
				new Promise<string>((resolve) => {
					release = resolve;
				}),
		);
		expect(tracing.spans()).toHaveLength(0);
		release("ok");
		await expect(pending).resolves.toBe("ok");
		expect(only().name).toBe("async.work");
	});

	it("records a sync throw with the ERROR status and rethrows it", () => {
		const boom = new Error("sync boom");
		expect(() =>
			record("sync.fail", () => {
				throw boom;
			}),
		).toThrow(boom);
		const done = only();
		expect(done.status).toEqual({
			code: SpanStatusCode.ERROR,
			message: "sync boom",
		});
		expect(done.events[0]?.name).toBe("exception");
		expect(done.events[0]?.attributes?.["exception.message"]).toBe("sync boom");
	});

	it("records a rejection, even a non-Error one, and rethrows it", async () => {
		await expect(
			record("async.fail", async () => {
				throw "plain string";
			}),
		).rejects.toBe("plain string");
		const done = only();
		expect(done.status.code).toBe(SpanStatusCode.ERROR);
		expect(done.events[0]?.attributes?.["exception.message"]).toBe(
			"plain string",
		);
	});

	it("nests a child span under the active one", () => {
		record("parent", () => record("child", () => undefined));
		const [child, parent] = tracing.spans();
		expect(child?.name).toBe("child");
		expect(child?.parentSpanContext?.spanId).toBe(parent?.spanContext().spanId);
	});
});

describe("setUser", () => {
	it("writes id, email, roles and the attribute-safe extra keys", () => {
		record("with.user", () =>
			setUser({
				id: 7,
				email: "ada@example.com",
				role: "admin",
				tenant: "acme",
				scopes: ["read", "write"],
				profile: { passwordHash: "secret" },
				toString: () => "nope",
			}),
		);
		const { attributes } = only();
		expect(attributes).toMatchObject({
			"user.id": "7",
			"user.email": "ada@example.com",
			"user.roles": ["admin"],
			"user.tenant": "acme",
			"user.scopes": ["read", "write"],
		});
		expect(attributes).not.toHaveProperty("user.profile");
		expect(attributes).not.toHaveProperty("user.toString");
		expect(JSON.stringify(attributes)).not.toContain("secret");
	});

	it("does nothing without an active span", () => {
		expect(() => setUser({ id: "1" })).not.toThrow();
		expect(tracing.spans()).toHaveLength(0);
	});
});

describe("trace context propagation", () => {
	it("injects the active trace into headers and extracts it back", () => {
		const headers: Record<string, string> = {};
		let traceId = "";
		record("outgoing", (active) => {
			traceId = active.spanContext().traceId;
			injectTraceContext(headers);
		});
		expect(headers.traceparent).toMatch(
			new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`),
		);
		const extracted = extractTraceContext(headers);
		expect(trace.getSpanContext(extracted)?.traceId).toBe(traceId);
		expect(trace.getSpanContext(extracted)?.isRemote).toBe(true);
	});

	it("continues an extracted trace in a new span", () => {
		const incoming = {
			traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
		};
		context.with(extractTraceContext(incoming), () =>
			record("continued", () => undefined),
		);
		const done = only();
		expect(done.spanContext().traceId).toBe("0af7651916cd43dd8448eb211c80319c");
		expect(done.parentSpanContext?.spanId).toBe("b7ad6b7169203331");
	});
});

describe("span decorators", () => {
	class UserService {
		@span()
		async findById(id: string): Promise<string> {
			return `user:${id}`;
		}

		@span({ name: "user.create", attributes: { operation: "create" } })
		create(name: string): string {
			if (!name) throw new Error("name required");
			return name;
		}
	}

	it("names the span after the class and method", async () => {
		await expect(new UserService().findById("3")).resolves.toBe("user:3");
		expect(only().name).toBe("UserService.findById");
	});

	it("takes a name and attributes, and records a throw", () => {
		const service = new UserService();
		expect(service.create("ada")).toBe("ada");
		expect(() => service.create("")).toThrow("name required");
		const [ok, failed] = tracing.spans();
		expect(ok?.name).toBe("user.create");
		expect(ok?.attributes.operation).toBe("create");
		expect(failed?.status.code).toBe(SpanStatusCode.ERROR);
	});

	it("wraps every method of a class, keeping `this`", async () => {
		@spanAll({ prefix: "order", attributes: { layer: "service" } })
		class OrderService {
			total = 5;
			async place(): Promise<number> {
				return this.total;
			}
			cancel(): string {
				return "cancelled";
			}
		}
		const service = new OrderService();
		await expect(service.place()).resolves.toBe(5);
		expect(service.cancel()).toBe("cancelled");
		expect(tracing.spans().map((done) => done.name)).toEqual([
			"order.place",
			"order.cancel",
		]);
		expect(tracing.spans()[0]?.attributes.layer).toBe("service");
	});

	it("defaults spanAll names to ClassName.method", () => {
		@spanAll()
		class Billing {
			charge(): number {
				return 1;
			}
		}
		new Billing().charge();
		expect(only().name).toBe("Billing.charge");
	});
});
