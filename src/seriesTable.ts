import { normaliseLabels } from "./instrument.js";
import type { Labels } from "./types.js";

/** One label value's place in the tree: the values of the next label, then a series. */
interface Node<S> {
	next: Map<string, Node<S>> | undefined;
	series: S | undefined;
}

const emptyNode = <S>(): Node<S> => ({ next: undefined, series: undefined });

/**
 * The series of one instrument, found by their label values.
 *
 * A tree with one level per declared label, not a map keyed by a string made
 * of the values: a measurement on a known series then builds nothing, and two
 * label sets can never meet on one key, whatever their values contain.
 */
export class SeriesTable<S> {
	readonly #metric: string;
	readonly #labelNames: readonly string[];
	/** In the order they were first recorded, which is the order of the scrape. */
	readonly #all = new Set<S>();
	#root: Node<S> = emptyNode();

	constructor(metric: string, labelNames: readonly string[]) {
		this.#metric = metric;
		this.#labelNames = labelNames;
	}

	get size(): number {
		return this.#all.size;
	}

	values(): IterableIterator<S> {
		return this.#all.values();
	}

	/**
	 * The series of `labels`, or `undefined`.
	 *
	 * Labels that are not exactly the declared ones, each a string or a finite
	 * number, take the checked way, which completes or refuses them.
	 */
	get(labels: Labels | undefined): S | undefined {
		const names = this.#labelNames;
		if (labels === undefined || labels === null) {
			return names.length === 0 ? this.#root.series : this.#checked(labels);
		}
		const given = Object.keys(labels);
		if (given.length !== names.length) return this.#checked(labels);
		let node: Node<S> | undefined = this.#root;
		for (let i = 0; i < names.length; i++) {
			const name = names[i];
			if (name === undefined || (given[i] !== name && !given.includes(name)))
				return this.#checked(labels);
			const value = labels[name];
			if (typeof value === "string") node = node.next?.get(value);
			else if (typeof value === "number" && Number.isFinite(value))
				node = node.next?.get(String(value));
			else return this.#checked(labels);
			// Not known: a label further on may still have to be refused.
			if (node === undefined) return this.#checked(labels);
		}
		return node.series;
	}

	#checked(labels: Labels | undefined): S | undefined {
		return this.#path(this.normalise(labels)).at(-1)?.series;
	}

	/** Every declared label present, each value a string; see {@link normaliseLabels}. */
	normalise(labels: Labels | undefined): Record<string, string> {
		return normaliseLabels(this.#metric, this.#labelNames, labels);
	}

	/** Add the series of labels {@link normalise} returned, not known yet. */
	add(labels: Readonly<Record<string, string>>, series: S): void {
		let node = this.#root;
		for (const name of this.#labelNames) {
			const value = labels[name] ?? "";
			node.next ??= new Map();
			let child = node.next.get(value);
			if (child === undefined) {
				child = emptyNode();
				node.next.set(value, child);
			}
			node = child;
		}
		node.series = series;
		this.#all.add(series);
	}

	/** Forget the series of `labels`, and the values nothing else uses. */
	remove(labels: Labels | undefined): void {
		const normalised = this.normalise(labels);
		const path = this.#path(normalised);
		const leaf = path.at(-1);
		if (leaf?.series === undefined) return;
		this.#all.delete(leaf.series);
		leaf.series = undefined;
		for (let depth = this.#labelNames.length - 1; depth >= 0; depth--) {
			const name = this.#labelNames[depth];
			const parent = path[depth];
			if (name === undefined || parent?.next === undefined) return;
			parent.next.delete(normalised[name] ?? "");
			if (parent.next.size > 0) return;
			parent.next = undefined;
		}
	}

	clear(): void {
		this.#all.clear();
		this.#root = emptyNode();
	}

	/** The nodes from the root to the series; empty when it is not known. */
	#path(labels: Readonly<Record<string, string>>): Node<S>[] {
		let node = this.#root;
		const path = [node];
		for (const name of this.#labelNames) {
			const child = node.next?.get(labels[name] ?? "");
			if (child === undefined) return [];
			node = child;
			path.push(node);
		}
		return path;
	}
}
