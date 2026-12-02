import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import {
	InMemorySpanExporter,
	SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace";

const exporter = new InMemorySpanExporter();
const processor = new SimpleSpanProcessor({ exporter });

// The test reads the spans back through this slot: the config is loaded by
// init(), not by the test.
globalThis[Symbol.for("parsec.test.otel-fixture")] = { exporter, processor };

export default {
	enabled: true,
	serviceName: "fixture-app",
	spanProcessors: [processor],
	instrumentations: [new HttpInstrumentation()],
};
