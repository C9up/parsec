import { Exception } from "@c9up/flare";
import { describe, expect, it } from "vitest";
import { errors } from "../../src/index.js";

describe("errors", () => {
	it("are exported from the entry as flare exceptions, one class per code", () => {
		const error = new errors.E_PARSEC_UNKNOWN_EXPORTER(["otel", "prometheus"]);
		expect(error).toBeInstanceOf(Exception);
		expect(error).toMatchObject({
			code: "E_PARSEC_UNKNOWN_EXPORTER",
			status: 500,
			message:
				'Parsec: unknown metrics exporter "otel". Declared exporters: prometheus',
		});
		for (const [name, ErrorClass] of Object.entries(errors)) {
			expect(ErrorClass.code).toBe(name);
		}
	});

	it("name the OpenTelemetry config path and the missing peer", () => {
		const cause = new Error("ENOENT");
		const config = new errors.E_PARSEC_OTEL_CONFIG(["/app/config/otel.js"], {
			cause,
		});
		expect(config).toMatchObject({
			code: "E_PARSEC_OTEL_CONFIG",
			status: 500,
			cause,
		});
		expect(config.message).toContain('"/app/config/otel.js"');
		expect(
			new errors.E_PARSEC_OTEL_CONFIG_INVALID(["/app/config/otel.js"]).message,
		).toBe(
			'Parsec: the OpenTelemetry config at "/app/config/otel.js" must export a configuration object.',
		);
		expect(
			new errors.E_PARSEC_OTEL_MISSING_PEER(["@opentelemetry/sdk-node"])
				.message,
		).toBe(
			'Parsec: the OpenTelemetry bootstrap needs "@opentelemetry/sdk-node". Install it next to @c9up/parsec.',
		);
	});
});
