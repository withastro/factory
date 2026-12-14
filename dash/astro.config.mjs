// @ts-check
import { createHash } from 'node:crypto';
import cloudflare from '@astrojs/cloudflare';
import solid from '@astrojs/solid-js';
import { generateHydrationScript } from '@solidjs/web';
import { defineConfig } from 'astro/config';

/**
 * Solid's renderer inlines a small hydration bootstrap (`_$HY`) that
 * Astro's CSP doesn't hash, which blocks every island. Hash the exact
 * script the installed Solid generates, so this tracks Solid upgrades.
 */
/** @type {`sha256-${string}`} */
const solidHydrationHash = `sha256-${createHash('sha256')
	.update(
		generateHydrationScript()
			.replace(/^<script[^>]*>/, '')
			.replace(/<\/script>[\s\S]*$/, ''),
	)
	.digest('base64')}`;

// The Factory dash. Served at /dash on the factory hostname, behind
// Cloudflare Access. Pages render on the server; the session list and the
// session view are Solid islands that stream live updates.
export default defineConfig({
	base: '/dash',
	output: 'server',
	adapter: cloudflare({ imageService: 'passthrough' }),
	integrations: [solid()],
	devToolbar: { enabled: false },
	// No Astro sessions, so the adapter doesn't provision a KV namespace.
	session: false,
	security: {
		// Hashes for Astro's own scripts and styles. Everything else stays shut.
		csp: {
			directives: [
				"default-src 'none'",
				"connect-src 'self'",
				// GitHub avatars: github.com/<login>.png redirects to the CDN.
				"img-src 'self' data: https://github.com https://avatars.githubusercontent.com",
				"font-src 'self'",
				"base-uri 'none'",
				"form-action 'self'",
				"frame-ancestors 'none'",
			],
			scriptDirective: { hashes: [solidHydrationHash] },
		},
	},
});
