import { defineMiddleware } from 'astro:middleware';
import { env } from 'cloudflare:workers';
import { isSameOrigin, verifyAccess } from './lib/access.ts';

/**
 * Every request is checked against Cloudflare Access, even though Access
 * already ran in front of the Worker: the Worker doesn't trust that it did.
 */
export const onRequest = defineMiddleware(async (context, next) => {
	const vars = env as unknown as {
		CF_ACCESS_TEAM_DOMAIN?: string;
		CF_ACCESS_AUD?: string;
		DASH_DEV_IDENTITY?: string;
	};
	const access = await verifyAccess(context.request, {
		teamDomain: vars.CF_ACCESS_TEAM_DOMAIN,
		audience: vars.CF_ACCESS_AUD,
		devIdentity: vars.DASH_DEV_IDENTITY,
	});
	if (!access.ok) {
		if (access.status === 500) console.error(access.reason);
		return new Response(access.reason, { status: access.status });
	}
	// Access's cookie would ride along on a cross-site request, so writes
	// must come from the dash itself.
	if (
		!['GET', 'HEAD'].includes(context.request.method) &&
		!isSameOrigin(context.request)
	) {
		return new Response('Cross-origin request.', { status: 403 });
	}
	context.locals.identity = access.identity;
	const response = await next();
	response.headers.set('cache-control', 'no-store');
	response.headers.set('x-frame-options', 'DENY');
	response.headers.set('referrer-policy', 'same-origin');
	response.headers.set('x-content-type-options', 'nosniff');
	return response;
});
