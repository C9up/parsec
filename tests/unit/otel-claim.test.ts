import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "../..");
const docs = join(root, "../../docs");

function files(dir: string): string[] {
	return readdirSync(dir).flatMap((entry) => {
		const path = join(dir, entry);
		return statSync(path).isDirectory() ? files(path) : [path];
	});
}

// The claim bug 013 removed: that AdonisJS ships no telemetry package, so
// parsec had nothing to match. @adonisjs/otel exists; parsec matches it.
const FALSE_CLAIMS = [
	/publishes no metrics or telemetry package/i,
	/no ream equivalent yet/i,
	/known gap/i,
	/no upstream/i,
	/does not start the OpenTelemetry SDK/i,
	/ne démarre pas le SDK OpenTelemetry/i,
];

describe("the @adonisjs/otel counterpart", () => {
	const scanned = [
		...files(join(root, "src")),
		...files(join(root, "stubs")),
		join(root, "README.md"),
		...[
			"en/reference/parsec.md",
			"fr/reference/parsec.md",
			"en/guides/digging-deeper/metrics.md",
			"fr/guides/digging-deeper/metrics.md",
		]
			.map((page) => join(docs, page))
			.filter((page) => existsSync(page)),
	];

	it("is never described as missing upstream again", () => {
		const hits = scanned.flatMap((path) => {
			const text = readFileSync(path, "utf8");
			return FALSE_CLAIMS.filter((claim) => claim.test(text)).map(
				(claim) => `${path}: ${claim.source}`,
			);
		});
		expect(hits).toEqual([]);
		expect(scanned.length).toBeGreaterThan(10);
	});

	it("is named in the types header, with the subpath that matches it", () => {
		const header = readFileSync(join(root, "src/types.ts"), "utf8");
		expect(header).toContain("@adonisjs/otel");
		expect(header).toContain("@c9up/parsec/otel");
	});
});
