import type { APIRoute } from 'astro';
import { factory } from '../../lib/factory.ts';

/** The session list, for the sidebar to refresh itself. */
export const GET: APIRoute = async () =>
	Response.json(await factory().listSessions());
