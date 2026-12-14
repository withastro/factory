import { env } from 'cloudflare:workers';
import type { DashApiRpc } from '../../../src/agent/dash-contracts.ts';

type Factory = Fetcher & DashApiRpc;

/**
 * In `astro dev`, scripted fixtures stand in for the factory, so local work
 * never touches production sessions or the real agent. Builds drop this.
 */
const fixtures: Factory | null = import.meta.env.DEV
	? (await import('./fixtures.ts')).createFixtureFactory()
	: null;

/**
 * The factory Worker's `DashApi` entrypoint, over a service binding: RPC
 * methods for sessions and messages, and `fetch` for the read-only Flue
 * conversation routes. The dash itself holds no credentials.
 */
export function factory(): Factory {
	return fixtures ?? (env as unknown as { FACTORY: Factory }).FACTORY;
}
