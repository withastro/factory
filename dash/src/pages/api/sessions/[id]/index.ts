import type { APIRoute } from 'astro';
import { factory } from '../../../../lib/factory.ts';
import { decodeParam } from '../../../../lib/format.ts';

/** One session's summary, without its transcript (that streams separately). */
export const GET: APIRoute = async ({ params }) => {
	const id = decodeParam(params.id);
	const detail = id ? await factory().getSession(id) : null;
	if (!detail) return new Response('Not found.', { status: 404 });
	return Response.json({ session: detail.session, running: detail.running });
};
