import { Hono } from 'hono';
import type {
	DashApiRpc,
	SendMessageResult,
} from '../../src/agent/dash-contracts.ts';
import { isSameOrigin, verifyAccess } from './access.ts';
import { BASE, renderPage, sessionPath } from './render.ts';

/**
 * The Factory dash: a list of agent sessions, each session's transcript,
 * and a chat box to steer the agent. Served at `/dash` on the factory's
 * hostname as its own Worker, behind Cloudflare Access (Core team only).
 * It holds no credentials: everything goes through the factory Worker's
 * `DashApi` RPC entrypoint on a service binding.
 */

interface DashEnv {
	FACTORY: Fetcher & DashApiRpc;
	CF_ACCESS_TEAM_DOMAIN?: string;
	CF_ACCESS_AUD?: string;
	/** Local development only. */
	DASH_DEV_IDENTITY?: string;
}

type DashHono = { Bindings: DashEnv; Variables: { identity: string } };

const app = new Hono<DashHono>().basePath(BASE);

app.use('*', async (c, next) => {
	const access = await verifyAccess(c.req.raw, {
		teamDomain: c.env.CF_ACCESS_TEAM_DOMAIN,
		audience: c.env.CF_ACCESS_AUD,
		devIdentity: c.env.DASH_DEV_IDENTITY,
	});
	if (!access.ok) {
		if (access.status === 500) console.error(access.reason);
		return c.text(access.reason, access.status);
	}
	c.set('identity', access.identity);
	c.header('cache-control', 'no-store');
	c.header('x-frame-options', 'DENY');
	c.header('referrer-policy', 'same-origin');
	c.header(
		'content-security-policy',
		"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
	);
	await next();
});

app.get('/', async (c) => {
	const sessions = await c.env.FACTORY.listSessions();
	return c.html(
		renderPage({ sessions, selected: null, identity: c.get('identity') }),
	);
});

app.get('/s/:id', async (c) => {
	const id = c.req.param('id');
	const [sessions, selected] = await Promise.all([
		c.env.FACTORY.listSessions(),
		c.env.FACTORY.getSession(id),
	]);
	if (!selected) {
		return c.html(
			renderPage({ sessions, selected: null, identity: c.get('identity') }),
			404,
		);
	}
	return c.html(
		renderPage({
			sessions,
			selected,
			identity: c.get('identity'),
			notice: noticeFor(c.req.query('notice')),
		}),
	);
});

app.post('/s/:id/messages', async (c) => {
	if (!isSameOrigin(c.req.raw)) return c.text('Cross-origin request.', 403);
	const id = c.req.param('id');
	const form = await c.req.formData();
	const body = form.get('body');
	const result: SendMessageResult = await c.env.FACTORY.sendMessage(id, {
		body: typeof body === 'string' ? body : '',
		author: c.get('identity'),
	});
	const target = sessionPath(id);
	return c.redirect(
		result.ok ? target : `${target}?notice=${result.reason}`,
		303,
	);
});

app.get('*', (c) => c.redirect(BASE, 302));

function noticeFor(reason: string | undefined): string | undefined {
	switch (reason) {
		case 'running':
			return 'Factory is still working on this session. Send your message when it finishes.';
		case 'empty':
			return 'The message was empty.';
		case 'too-long':
			return 'The message was too long.';
		case 'not-found':
			return 'That session no longer exists.';
		default:
			return undefined;
	}
}

export default app;
