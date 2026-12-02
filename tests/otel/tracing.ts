import { context, propagation, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import {
	InMemorySpanExporter,
	type ReadableSpan,
	SimpleSpanProcessor,
	TracerProvider,
} from "@opentelemetry/sdk-trace";

/**
 * A real tracer provider whose spans land in memory, registered as the
 * global one with async-context propagation and the W3C propagator.
 */
export function installTracing(): {
	exporter: InMemorySpanExporter;
	spans(): ReadableSpan[];
	uninstall(): Promise<void>;
} {
	trace.disable();
	context.disable();
	propagation.disable();
	const exporter = new InMemorySpanExporter();
	const provider = new TracerProvider({
		spanProcessors: [new SimpleSpanProcessor({ exporter })],
	});
	const contextManager = new AsyncLocalStorageContextManager().enable();
	context.setGlobalContextManager(contextManager);
	trace.setGlobalTracerProvider(provider);
	propagation.setGlobalPropagator(new W3CTraceContextPropagator());
	return {
		exporter,
		spans: () => exporter.getFinishedSpans(),
		async uninstall() {
			await provider.shutdown();
			trace.disable();
			context.disable();
			propagation.disable();
		},
	};
}
