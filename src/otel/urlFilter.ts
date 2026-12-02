/**
 * Which incoming requests get no server span: health checks, scrapes, static
 * files, dev-server paths and `OPTIONS` preflights by default. They are
 * frequent and tell nothing, and a trace backend bills by span.
 */

import type { OtelHttpConfig, OtelIncomingRequest } from "./config.js";

export const DEFAULT_IGNORED_URLS: readonly string[] = [
	"/health",
	"/healthz",
	"/internal/healthz",
	"/ready",
	"/readiness",
	"/metrics",
	"/internal/metrics",
	"/favicon.ico",
	"/robots.txt",
	"/sitemap.xml",
	"/manifest.json",
	"/site.webmanifest",
	"/browserconfig.xml",
	"/ads.txt",
];

const STATIC_FILE_EXTENSIONS = new Set([
	"css",
	"js",
	"mjs",
	"cjs",
	"ts",
	"tsx",
	"jsx",
	"map",
	"woff",
	"woff2",
	"ttf",
	"eot",
	"otf",
	"svg",
	"png",
	"jpg",
	"jpeg",
	"gif",
	"webp",
	"ico",
	"avif",
	"mp4",
	"webm",
	"mp3",
	"ogg",
	"wav",
	"pdf",
	"vue",
	"svelte",
	"webmanifest",
	"txt",
	"xml",
]);

const DEV_SERVER_PATTERNS = [
	"/@vite/",
	"/@id/",
	"/@fs/",
	"/__vite",
	"/@react-refresh",
];

export class HttpUrlFilter {
	readonly #ignoredUrls: readonly string[];
	readonly #ignoreStaticFiles: boolean;
	readonly #ignoreOptionsRequests: boolean;
	readonly #hook: OtelHttpConfig["ignoreIncomingRequestHook"];

	constructor(config: OtelHttpConfig = {}) {
		const own = config.ignoredUrls ?? [];
		this.#ignoredUrls =
			config.mergeIgnoredUrls === false
				? own
				: [...DEFAULT_IGNORED_URLS, ...own];
		this.#ignoreStaticFiles = config.ignoreStaticFiles !== false;
		this.#ignoreOptionsRequests = config.ignoreOptionsRequests !== false;
		this.#hook = config.ignoreIncomingRequestHook;
	}

	#isStaticFile(path: string): boolean {
		const last = path.split("/").pop() ?? "";
		const dot = last.lastIndexOf(".");
		if (dot === -1) return false;
		return STATIC_FILE_EXTENSIONS.has(last.slice(dot + 1).toLowerCase());
	}

	#matches(path: string, pattern: string): boolean {
		if (pattern.endsWith("/*")) {
			const prefix = pattern.slice(0, -2);
			return path === prefix || path.startsWith(`${prefix}/`);
		}
		return path === pattern || path.startsWith(`${pattern}/`);
	}

	/** `true` when the request must not be traced. */
	shouldIgnore(request: OtelIncomingRequest): boolean {
		if (this.#ignoreOptionsRequests && request.method === "OPTIONS")
			return true;
		const path = request.url.split("?")[0] ?? "";
		if (this.#ignoreStaticFiles) {
			if (this.#isStaticFile(path)) return true;
			if (DEV_SERVER_PATTERNS.some((pattern) => path.startsWith(pattern))) {
				return true;
			}
		}
		if (this.#ignoredUrls.some((pattern) => this.#matches(path, pattern))) {
			return true;
		}
		return this.#hook?.(request) === true;
	}
}
