/**
 * The dash's read-only window onto Flue's conversation routes. Pure, so the
 * rules can be tested without the Workers runtime; `DashApi.fetch` applies
 * them.
 */

/** Query parameters of Flue's read routes that the dash may pass through. */
const CONVERSATION_QUERY = new Set([
	'view',
	'offset',
	'live',
	'limit',
	'from',
	'before',
]);

export type ConversationRead =
	| { ok: true; sessionId: string; target: URL }
	| { ok: false; status: 404 | 405 };

/**
 * Maps a dash request (`GET /conversations/:id?view=…`) to the agent
 * router's URL for that session. Only reads are allowed, and only known
 * query parameters pass through.
 */
export function conversationRead(method: string, url: URL): ConversationRead {
	if (method !== 'GET' && method !== 'HEAD') return { ok: false, status: 405 };
	const match = /^\/conversations\/([^/]+)$/.exec(url.pathname);
	if (!match?.[1]) return { ok: false, status: 404 };
	let sessionId: string;
	try {
		sessionId = decodeURIComponent(match[1]);
	} catch {
		return { ok: false, status: 404 };
	}
	const target = new URL(
		`https://factory.internal/${encodeURIComponent(sessionId)}`,
	);
	for (const [key, value] of url.searchParams) {
		if (CONVERSATION_QUERY.has(key)) target.searchParams.append(key, value);
	}
	return { ok: true, sessionId, target };
}
