import type { APIRoute } from 'astro';
import type { SendMessageResult } from '../../../../../../src/agent/dash-contracts.ts';
import { factory } from '../../../../lib/factory.ts';
import { decodeParam } from '../../../../lib/format.ts';
import { displayName } from '../../../../lib/identity.ts';

/**
 * Sends a chat message to the session's agent, signed with the sender's
 * Access identity. The middleware has already checked the origin.
 */
export const POST: APIRoute = async ({ params, request, locals }) => {
	const id = decodeParam(params.id);
	if (!id) return new Response('Not found.', { status: 404 });
	if (!request.headers.get('content-type')?.includes('application/json')) {
		return new Response('Expected JSON.', { status: 415 });
	}
	const payload = (await request.json().catch(() => null)) as {
		body?: unknown;
	} | null;
	const result: SendMessageResult = await factory().sendMessage(id, {
		body: typeof payload?.body === 'string' ? payload.body : '',
		author: displayName(locals.identity, locals.githubLogin),
	});
	return Response.json(result, {
		status: result.ok ? 202 : statusFor(result.reason),
	});
};

function statusFor(reason: string): number {
	switch (reason) {
		case 'not-found':
			return 404;
		case 'running':
			return 409;
		default:
			return 400;
	}
}
