/**
 * The signed-in maintainer's GitHub login. Access's JWT only carries an
 * email, but Access's identity endpoint reports the GitHub user ID for
 * GitHub sign-ins, and the factory resolves that to a login with its
 * GitHub App. Results are cached per isolate.
 */

const cache = new Map<string, { login: string | null; expires: number }>();
const HIT_TTL_MS = 6 * 60 * 60 * 1000;
const MISS_TTL_MS = 5 * 60 * 1000;

export async function resolveGitHubLogin(options: {
	request: Request;
	teamDomain: string;
	identity: string;
	lookup: (id: number) => Promise<string | null>;
}): Promise<string | null> {
	const { request, identity } = options;
	const hit = cache.get(identity);
	if (hit && hit.expires > Date.now()) return hit.login;

	let login: string | null = null;
	try {
		const token = readCookie(request.headers.get('cookie'), 'CF_Authorization');
		if (token) {
			const teamDomain = options.teamDomain.replace(/\/$/, '');
			const response = await fetch(
				`${teamDomain}/cdn-cgi/access/get-identity`,
				{
					headers: { cookie: `CF_Authorization=${token}` },
				},
			);
			if (response.ok) {
				const id = githubUserId(await response.json(), identity);
				if (id !== null) login = await options.lookup(id);
			}
		}
	} catch (error) {
		console.warn(
			JSON.stringify({
				message: 'Could not resolve GitHub login',
				error: error instanceof Error ? error.message : String(error),
			}),
		);
	}
	cache.set(identity, {
		login,
		expires: Date.now() + (login ? HIT_TTL_MS : MISS_TTL_MS),
	});
	return login;
}

/**
 * The GitHub user ID in an Access identity, if the user signed in with
 * GitHub and the identity belongs to the verified email.
 */
export function githubUserId(identity: unknown, email: string): number | null {
	if (!identity || typeof identity !== 'object') return null;
	const value = identity as {
		id?: unknown;
		email?: unknown;
		idp?: { type?: unknown };
	};
	if (value.idp?.type !== 'github') return null;
	if (value.email !== email) return null;
	return typeof value.id === 'number' &&
		Number.isSafeInteger(value.id) &&
		value.id > 0
		? value.id
		: null;
}

export function readCookie(header: string | null, name: string): string | null {
	if (!header) return null;
	for (const part of header.split(';')) {
		const index = part.indexOf('=');
		if (index === -1) continue;
		if (part.slice(0, index).trim() === name) {
			const value = part.slice(index + 1).trim();
			return value || null;
		}
	}
	return null;
}

/** How a maintainer is shown: `@login` when known, else the email. */
export function displayName(identity: string, login: string | null): string {
	return login ? `@${login}` : identity;
}
