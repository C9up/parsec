/**
 * Span decorators.
 *
 *   class UserService {
 *     @span()
 *     async findById(id: string) {}          // span "UserService.findById"
 *
 *     @span({ name: "user.create", attributes: { operation: "create" } })
 *     async create(data: UserData) {}
 *   }
 *
 *   @spanAll({ prefix: "order" })              // spans "order.<method>"
 *   class OrderService {}
 *
 * Legacy (`experimentalDecorators`) decorators, the form the rest of the
 * framework uses. Built on {@link record}: a promise returned by the method
 * comes back as a plain promise, so custom promise methods or
 * `Symbol.asyncIterator` on it are not kept.
 */

import type { Attributes } from "@opentelemetry/api";
import { record } from "./helpers.js";

export interface SpanOptions {
	/** Span name. Defaults to `ClassName.method`. */
	name?: string;
	attributes?: Attributes;
}

export interface SpanAllOptions {
	/** Span names become `prefix.method`. Defaults to `ClassName.method`. */
	prefix?: string;
	attributes?: Attributes;
}

function wrap(
	className: string,
	propertyKey: string,
	original: (...args: unknown[]) => unknown,
	options: SpanOptions | undefined,
): (this: unknown, ...args: unknown[]) => unknown {
	const name = options?.name ?? `${className}.${propertyKey}`;
	return function (this: unknown, ...args: unknown[]): unknown {
		return record(name, (active) => {
			if (options?.attributes) active.setAttributes(options.attributes);
			return original.apply(this, args);
		});
	};
}

function isMethod(value: unknown): value is (...args: unknown[]) => unknown {
	return typeof value === "function";
}

/** Wrap one method in a span. */
export function span(options?: SpanOptions) {
	return (
		target: object,
		propertyKey: string | symbol,
		descriptor: PropertyDescriptor,
	): PropertyDescriptor => {
		const original: unknown = descriptor.value;
		if (!isMethod(original)) return descriptor;
		descriptor.value = wrap(
			target.constructor.name,
			String(propertyKey),
			original,
			options,
		);
		return descriptor;
	};
}

/** Wrap every method of a class's prototype in a span. */
export function spanAll(options?: SpanAllOptions) {
	return <C extends abstract new (...args: never[]) => unknown>(
		target: C,
	): C => {
		const prototype: unknown = target.prototype;
		if (typeof prototype !== "object" || prototype === null) return target;
		for (const propertyName of Object.getOwnPropertyNames(prototype)) {
			if (propertyName === "constructor") continue;
			const descriptor = Object.getOwnPropertyDescriptor(
				prototype,
				propertyName,
			);
			const original: unknown = descriptor?.value;
			if (!descriptor || !isMethod(original)) continue;
			Object.defineProperty(prototype, propertyName, {
				...descriptor,
				value: wrap(target.name, propertyName, original, {
					name: options?.prefix
						? `${options.prefix}.${propertyName}`
						: undefined,
					attributes: options?.attributes,
				}),
			});
		}
		return target;
	};
}
