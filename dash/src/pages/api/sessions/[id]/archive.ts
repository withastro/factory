import type { APIRoute } from 'astro';
import { factory } from '../../../../lib/factory.ts';
import { decodeParam } from '../../../../lib/format.ts';

/**
 * Archives or un-archives a session: `{ "archived": true | false }`. The
 * middleware has already checked the origin.
 */
export const POST: APIRoute = async ({ params, request }) => {
	const id = decodeParam(params.id);
	if (!id) return new Response('Not found.', { status: 404 });
	if (!request.headers.get('content-type')?.includes('application/json')) {
		return new Response('Expected JSON.', { status: 415 });
	}
	const payload = (await request.json().catch(() => null)) as {
		archived?: unknown;
	} | null;
	if (typeof payload?.archived !== 'boolean') {
		return new Response('Expected { "archived": boolean }.', { status: 400 });
	}
	const found = await factory().setArchived(id, payload.archived);
	return found
		? Response.json({ ok: true, archived: payload.archived })
		: new Response('Not found.', { status: 404 });
};
