import { describe, expect, it } from "vitest";
import { SeriesTable } from "../../src/seriesTable.js";
import type { Labels } from "../../src/types.js";

function tableOf(labelNames: string[]) {
	const table = new SeriesTable<string>("m", labelNames);
	const add = (labels: Labels | undefined, series: string) =>
		table.add(table.normalise(labels), series);
	return { table, add };
}

describe("parsec > SeriesTable", () => {
	it("finds a series whatever the order of the labels", () => {
		const { table, add } = tableOf(["a", "b"]);
		add({ a: "1", b: "2" }, "one");
		expect(table.get({ b: "2", a: "1" })).toBe("one");
		expect(table.get({ a: "2", b: "1" })).toBeUndefined();
	});

	it("reads a number as the string it is recorded as", () => {
		const { table, add } = tableOf(["status"]);
		add({ status: 200 }, "ok");
		expect(table.get({ status: "200" })).toBe("ok");
		expect(table.get({ status: 200 })).toBe("ok");
	});

	it("takes a label not given as empty", () => {
		const { table, add } = tableOf(["a", "b"]);
		add({ a: "1" }, "partial");
		expect(table.get({ a: "1" })).toBe("partial");
		expect(table.get({ a: "1", b: "" })).toBe("partial");
		add(undefined, "none");
		expect(table.get({})).toBe("none");
	});

	it("holds the one series of an instrument without labels", () => {
		const { table, add } = tableOf([]);
		expect(table.get(undefined)).toBeUndefined();
		add(undefined, "only");
		expect(table.get(undefined)).toBe("only");
		expect(table.get({})).toBe("only");
		table.remove(undefined);
		expect(table.size).toBe(0);
	});

	it("refuses an undeclared label even next to known values", () => {
		const { table, add } = tableOf(["a", "b"]);
		add({ a: "1" }, "partial");
		expect(() => table.get({ a: "1", c: "x" })).toThrow(/c/);
		expect(() => table.get({ a: "1", b: "", c: "x" })).toThrow(/c/);
	});

	it("refuses a value that is not a label value, known path or not", () => {
		const { table, add } = tableOf(["a", "b"]);
		add({ a: "1", b: "2" }, "one");
		expect(() => table.get({ a: "1", b: Number.NaN })).toThrow(/NaN/);
		expect(() => table.get({ a: "other", b: Number.NaN })).toThrow(/NaN/);
	});

	it("does not take an inherited value for a given one", () => {
		const { table, add } = tableOf(["constructor"]);
		add({}, "empty");
		expect(table.get({})).toBe("empty");
	});

	it("removes one series and leaves its neighbours, in order", () => {
		const { table, add } = tableOf(["a", "b"]);
		add({ a: "1", b: "1" }, "11");
		add({ a: "1", b: "2" }, "12");
		add({ a: "2", b: "1" }, "21");
		table.remove({ a: "1", b: "1" });
		table.remove({ a: "9", b: "9" });
		expect([...table.values()]).toEqual(["12", "21"]);
		expect(table.get({ a: "1", b: "1" })).toBeUndefined();
		expect(table.get({ a: "1", b: "2" })).toBe("12");
		table.remove({ a: "1", b: "2" });
		add({ a: "1", b: "1" }, "11 again");
		expect([...table.values()]).toEqual(["21", "11 again"]);
	});

	it("forgets everything on clear", () => {
		const { table, add } = tableOf(["a"]);
		add({ a: "1" }, "one");
		table.clear();
		expect(table.size).toBe(0);
		expect(table.get({ a: "1" })).toBeUndefined();
	});
});
