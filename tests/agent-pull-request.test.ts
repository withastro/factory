import { describe, expect, it } from 'vitest';
import {
	disclosingText,
	fixDestination,
	PUBLIC_FIX_STATES,
	pullRequestBranch,
	withCollaborator,
} from '../src/agent/tools/pull-request-guards.ts';

describe('open_pull_request guards', () => {
	it('only lets fixes for closed or published advisories go public', () => {
		expect(PUBLIC_FIX_STATES.has('closed')).toBe(true);
		expect(PUBLIC_FIX_STATES.has('published')).toBe(true);
		expect(PUBLIC_FIX_STATES.has('triage')).toBe(false);
		expect(PUBLIC_FIX_STATES.has('draft')).toBe(false);
	});

	it('catches text that would tie a public change to an advisory', () => {
		expect(disclosingText('Fix GHSA-2jw4-5gj6-5hw2')).toBeDefined();
		expect(disclosingText('fixes CVE-2026-1234')).toBeDefined();
		expect(disclosingText('Prevent a DoS vulnerability')).toBeDefined();
		expect(disclosingText('Reported via security advisory')).toBeDefined();
		expect(disclosingText('exploitable under load')).toBeDefined();
	});

	it('allows ordinary bug-fix wording', () => {
		expect(
			disclosingText(
				'fix-memory-cache-revalidation',
				'Coalesce background revalidations in memoryCache()',
				'Only one revalidation per stale entry runs at a time.',
			),
		).toBeUndefined();
	});

	it('pushes to a factory/ branch', () => {
		expect(pullRequestBranch('fix-memory-cache')).toBe(
			'factory/fix-memory-cache',
		);
	});
});

describe('fix destination', () => {
	it('sends fixes for open advisories to the private fork', () => {
		expect(fixDestination('triage')).toBe('private-fork');
		expect(fixDestination('draft')).toBe('private-fork');
		expect(fixDestination('closed')).toBe('public');
		expect(fixDestination('published')).toBe('public');
	});

	it('keeps existing advisory collaborators when adding the fix bot', () => {
		expect(withCollaborator(['Tibic4'], 'astro-author')).toEqual([
			'Tibic4',
			'astro-author',
		]);
		expect(withCollaborator(['Astro-Author'], 'astro-author')).toBeNull();
	});
});
