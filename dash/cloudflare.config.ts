import { bindings, defineConfig, triggers } from 'cf/config';

/**
 * The Factory dash: agent sessions, live transcripts, and a chat box. Its
 * own Worker so Cloudflare Access can scope to /dash on the factory
 * hostname without touching the webhook endpoint. Routes take precedence
 * over the factory Worker's custom domain on the same hostname.
 *
 * The Astro adapter supplies the entrypoint.
 */
export default defineConfig((ctx) => ({
	worker: {
		name: 'factory-dash',
		compatibilityDate: '2026-08-10',
		workersDev: false,
		previewUrls: false,
		triggers: [
			triggers.fetch({
				pattern: 'factory1.astro.build/dash*',
				zone: 'astro.build',
			}),
		],
		env: {
			CF_ACCESS_TEAM_DOMAIN: bindings.text(
				'https://cf-astro.cloudflareaccess.com',
			),
			// The Application Audience (AUD) tag of the "factory1" Access
			// application covering factory1.astro.build/dash* (policy: GitHub
			// Core Maintainers).
			CF_ACCESS_AUD: bindings.text(
				'1c67478971f221e3d1ee02e63eb908777ccfce54f0c0e1c143952762084a5d0d',
			),
			// The factory Worker's DashApi entrypoint: session RPC and the
			// read-only conversation stream. The dash holds no credentials.
			// Local dev uses fixtures instead (see src/lib/fixtures.ts), so it
			// never reaches production sessions or the real agent.
			FACTORY: bindings.worker({ worker: 'factory', exportName: 'DashApi' }),
			// Local development only: sign in as this identity without Access.
			// The dash also requires a localhost request before it honors it.
			...(ctx.mode === 'development'
				? {
						DASH_DEV_IDENTITY: bindings.text(
							process.env.DASH_DEV_IDENTITY ?? 'dev@localhost',
						),
						DASH_DEV_GITHUB_LOGIN: bindings.text(
							process.env.DASH_DEV_GITHUB_LOGIN ?? 'octocat',
						),
					}
				: {}),
		},
		observability: { enabled: true },
	},
}));
