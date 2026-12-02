/**
 * Starts OpenTelemetry before the application loads.
 *
 *   // otel.ts, at the application root
 *   import { init } from "@c9up/parsec/otel/init"
 *   await init(import.meta.dirname)
 *
 *   // bin/server.ts, first line
 *   import "../otel.js"
 *
 * Instrumentation patches a module when it is imported, so the SDK has to run
 * before the application imports anything it should trace.
 *
 * `OTEL_SDK_DISABLED=true` stops everything here: no loader hook, no config
 * read, no SDK.
 */

import { register } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	E_PARSEC_OTEL_CONFIG,
	E_PARSEC_OTEL_CONFIG_INVALID,
} from "../errors.js";
import { isOtelConfig, isOtelEnabled, type OtelConfig } from "./config.js";
import { loadPeer, OtelManager } from "./OtelManager.js";

/** Whether `OTEL_SDK_DISABLED` turns the SDK off, as the OTel spec reads it. */
export function isSdkDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.OTEL_SDK_DISABLED?.trim().toLowerCase() === "true";
}

async function loadConfig(path: string): Promise<OtelConfig> {
	let loaded: unknown;
	try {
		const mod: unknown = await import(pathToFileURL(path).href);
		loaded =
			typeof mod === "object" && mod !== null && "default" in mod
				? mod.default
				: mod;
	} catch (error) {
		throw new E_PARSEC_OTEL_CONFIG([path], { cause: error });
	}
	if (!loaded || !isOtelConfig(loaded)) {
		throw new E_PARSEC_OTEL_CONFIG_INVALID([path]);
	}
	return loaded;
}

let hooks: Promise<() => Promise<void>> | undefined;

/**
 * Register the ESM loader hook instrumentations need to patch `import`ed
 * modules, once per process: a second `init()` reuses the first channel
 * instead of stacking another hook. Answers a function that waits until the
 * loader has every hook.
 */
function setupHooks(): Promise<() => Promise<void>> {
	hooks ??= loadPeer(
		"import-in-the-middle",
		() => import("import-in-the-middle"),
	).then(({ createAddHookMessageChannel }) => {
		const { registerOptions, waitForAllMessagesAcknowledged } =
			createAddHookMessageChannel();
		register("import-in-the-middle/hook.mjs", import.meta.url, registerOptions);
		return waitForAllMessagesAcknowledged;
	});
	return hooks;
}

/**
 * Load `<dirname>/config/otel.js` and start the SDK it describes.
 *
 * Answers the started manager, or `null` when OpenTelemetry is disabled by
 * `OTEL_SDK_DISABLED` or by the config.
 */
export async function init(dirname: string): Promise<OtelManager | null> {
	if (isSdkDisabled()) return null;
	const waitForHooks = await setupHooks();
	const config = await loadConfig(join(dirname, "config/otel.js"));
	if (!isOtelEnabled(config)) return null;
	const manager = await OtelManager.create(config);
	manager?.start();
	await waitForHooks();
	return manager;
}
