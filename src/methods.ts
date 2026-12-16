/**
 * The HTTP methods parsec names as they are: the nine of RFC 9110 and RFC
 * 5789, the list the OpenTelemetry HTTP semantic conventions know.
 *
 * A method reaches parsec straight from the wire: ream's native front end
 * forwards any extension method the client sends, of any length. A metric
 * label or a span name taken from it as is would be a set of values chosen
 * by whoever sends the requests, so anything else is folded into one value.
 */
const KNOWN_METHODS = new Set([
	"GET",
	"HEAD",
	"POST",
	"PUT",
	"PATCH",
	"DELETE",
	"OPTIONS",
	"TRACE",
	"CONNECT",
]);

/** The method upper-cased when it is one of the known ones, else `undefined`. */
export function knownMethod(method: string): string | undefined {
	const upper = method.toUpperCase();
	return KNOWN_METHODS.has(upper) ? upper : undefined;
}
