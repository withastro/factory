import type { APIRoute } from 'astro';
import { factory } from '../../../lib/factory.ts';
import { decodeParam } from '../../../lib/format.ts';

/**
 * Flue's read-only conversation routes for one session (snapshot and live
 * updates over SSE), proxied to the factory. `@flue/sdk`'s `observe()` in
 * the session view reads from here. Streams pass through as they arrive.
 */
export const GET: APIRoute = async ({ params, request }) => {
	const id = decodeParam(params.id);
	if (!id) return new Response('Not found.', { status: 404 });
	const incoming = new URL(request.url);
	const target = new URL(
		`https://factory.internal/conversations/${encodeURIComponent(id)}`,
	);
	target.search = incoming.search;
	const response = await factory().fetch(
		new Request(target, { signal: request.signal }),
	);
	const headers = new Headers(response.headers);
	headers.set('cache-control', 'no-store');
	return new Response(response.body, { status: response.status, headers });
};
