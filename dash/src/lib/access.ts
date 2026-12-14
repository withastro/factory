import { createRemoteJWKSet, jwtVerify } from 'jose';

/**
 * Cloudflare Access in front of the dash. Access itself decides who gets in
 * (the Core team's GitHub group); the Worker doesn't trust that it ran, and
 * verifies the Access JWT on every request — the same check the telemetry
 * dashboard does.
 */

export interface AccessConfig {
	teamDomain: string | undefined;
	audience: string | undefined;
	/** Local development only; see `devIdentity`. */
	devIdentity?: string | undefined;
	/** Local development only: the GitHub login for the dev identity. */
	devGitHubLogin?: string | undefined;
}

export type AccessResult =
	| { ok: true; identity: string; githubLogin?: string }
	| { ok: false; status: 401 | 403 | 500; reason: string };

const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

export async function verifyAccess(
	request: Request,
	config: AccessConfig,
): Promise<AccessResult> {
	const dev = devIdentity(request, config);
	if (dev) {
		const login = config.devGitHubLogin?.trim();
		return login
			? { ok: true, identity: dev, githubLogin: login }
			: { ok: true, identity: dev };
	}

	const audience = config.audience?.trim();
	const teamDomain = config.teamDomain?.trim().replace(/\/$/, '');
	if (!audience || !teamDomain || audience.startsWith('<')) {
		return {
			ok: false,
			status: 500,
			reason: 'Cloudflare Access is not configured.',
		};
	}
	const token = request.headers.get('cf-access-jwt-assertion');
	if (!token) {
		return { ok: false, status: 401, reason: 'Missing Access token.' };
	}
	try {
		let jwks = jwksCache.get(teamDomain);
		if (!jwks) {
			jwks = createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`));
			jwksCache.set(teamDomain, jwks);
		}
		const { payload } = await jwtVerify(token, jwks, {
			issuer: teamDomain,
			audience,
		});
		const identity =
			typeof payload.email === 'string'
				? payload.email
				: typeof payload.common_name === 'string'
					? `service:${payload.common_name}`
					: typeof payload.sub === 'string'
						? `user:${payload.sub}`
						: undefined;
		if (!identity) {
			return {
				ok: false,
				status: 403,
				reason: 'Access token has no identity.',
			};
		}
		return { ok: true, identity };
	} catch (error) {
		console.warn(
			JSON.stringify({
				message: 'Cloudflare Access JWT validation failed',
				error: error instanceof Error ? error.message : String(error),
			}),
		);
		return { ok: false, status: 403, reason: 'Invalid Access token.' };
	}
}

/**
 * A fixed identity for `wrangler dev`, so the dash runs locally without
 * Access. It needs both the `DASH_DEV_IDENTITY` variable and a localhost
 * request, so setting the variable on a deployed Worker can't open it up.
 */
export function devIdentity(
	request: Request,
	config: Pick<AccessConfig, 'devIdentity'>,
): string | undefined {
	const identity = config.devIdentity?.trim();
	if (!identity) return undefined;
	const { hostname } = new URL(request.url);
	return hostname === 'localhost' || hostname === '127.0.0.1'
		? identity
		: undefined;
}

/**
 * Writes must come from the dash itself. Access's cookie would ride
 * along on a cross-site form post, so the Origin header is checked too.
 */
export function isSameOrigin(request: Request): boolean {
	const origin = request.headers.get('origin');
	if (!origin) return false;
	return origin === new URL(request.url).origin;
}
