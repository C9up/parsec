/**
 * Prometheus text exposition format (version 0.0.4), written from scratch.
 *
 * Kept in its own module because the escaping is the part that breaks
 * silently. A label value carrying a quote or a newline does not produce a
 * wrong number — it produces a body the scraper rejects, taking every OTHER
 * metric in the process down with it, and the only symptom is a target that
 * has gone quiet.
 *
 * Unlike a line-delimited format where a terminator cannot be represented at
 * all, this one DEFINES escapes for exactly three characters, so the right
 * answer here is to escape rather than reject.
 */

import { E_PARSEC_INVALID_NAME } from "./errors.js";

const METRIC_NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const TO_ESCAPE = /[\\"\n]/;

/** Validate a metric name, at declaration time. */
export function assertMetricName(name: string): void {
	// The type check first: `RegExp.test(undefined)` tests the string
	// "undefined", which is a perfectly valid name.
	if (typeof name !== "string" || !METRIC_NAME.test(name)) {
		throw new E_PARSEC_INVALID_NAME([
			"metric",
			name,
			"it must match [a-zA-Z_:][a-zA-Z0-9_:]*",
		]);
	}
}

/** Validate a label name, at declaration time. */
export function assertLabelName(name: string): void {
	if (typeof name !== "string" || !LABEL_NAME.test(name)) {
		throw new E_PARSEC_INVALID_NAME([
			"label",
			name,
			"it must match [a-zA-Z_][a-zA-Z0-9_]*",
		]);
	}
	// `__name__`, `__meta_*` and friends belong to the scraper. A metric that
	// sets one does not fail — it overwrites the scraper's own idea of what
	// the series is, which is worse.
	if (name.startsWith("__")) {
		throw new E_PARSEC_INVALID_NAME([
			"label",
			name,
			"names beginning with __ are reserved for the scraper",
		]);
	}
}

/**
 * Escape a label value: backslash, double quote and newline, in that order.
 *
 * Backslash FIRST. Escaping the quote first would then have its introduced
 * backslash escaped again by the backslash pass, turning `"` into `\\"` —
 * which closes the label early and corrupts the rest of the line.
 */
export function escapeLabelValue(value: string): string {
	// Almost no value has anything to escape, and one search is cheaper than
	// three.
	if (!TO_ESCAPE.test(value)) return value;
	return value
		.replaceAll("\\", "\\\\")
		.replaceAll('"', '\\"')
		.replaceAll("\n", "\\n");
}

/** Escape a HELP docstring: backslash and newline only — quotes are literal there. */
export function escapeHelp(value: string): string {
	return value.replaceAll("\\", "\\\\").replaceAll("\n", "\\n");
}

/**
 * Render a number the way the format expects.
 *
 * `Infinity` must be written `+Inf`; JavaScript's own `String(Infinity)` is
 * `"Infinity"`, which the parser rejects.
 */
export function formatValue(value: number): string {
	if (Number.isNaN(value)) return "NaN";
	if (value === Number.POSITIVE_INFINITY) return "+Inf";
	if (value === Number.NEGATIVE_INFINITY) return "-Inf";
	return String(value);
}

/**
 * `a="1"` for every label, sorted by name so a series renders identically
 * between scrapes regardless of the order labels happened to be written in —
 * it makes a diff of two scrapes readable, and the tests deterministic.
 */
function sortedPairs(
	labels: Readonly<Record<string, string>>,
): { name: string; text: string }[] {
	return Object.entries(labels)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([name, value]) => ({
			name,
			text: `${name}="${escapeLabelValue(value)}"`,
		}));
}

/** Render `{a="1",b="2"}`, or an empty string when there are no labels. */
export function formatLabels(labels: Readonly<Record<string, string>>): string {
	const pairs = sortedPairs(labels);
	if (pairs.length === 0) return "";
	return `{${pairs.map((pair) => pair.text).join(",")}}`;
}

/**
 * The labels of a histogram's bucket lines, cut where the bound goes:
 * `{a="1",le="` and `",z="2"}`. The bound is the only part that differs from
 * one bucket to the next, and `le` keeps its sorted place among the others.
 */
export function formatBucketLabels(labels: Readonly<Record<string, string>>): {
	before: string;
	after: string;
} {
	let before = "{";
	let after = '"';
	for (const { name, text } of sortedPairs(labels)) {
		if (name < "le") before += `${text},`;
		else after += `,${text}`;
	}
	return { before: `${before}le="`, after: `${after}}` };
}

/** One `# HELP` / `# TYPE` pair. */
export function formatMetadata(
	name: string,
	type: "counter" | "gauge" | "histogram",
	help: string,
): string {
	return `# HELP ${name} ${escapeHelp(help)}\n# TYPE ${name} ${type}`;
}

/** One sample line; `labels` as {@link formatLabels} renders them. */
export function formatSample(
	name: string,
	labels: string,
	value: number,
): string {
	return `${name}${labels} ${formatValue(value)}`;
}
