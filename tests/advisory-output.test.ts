import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { AdvisoryTriageResult } from '../src/advisory/contracts.ts';
import { discordDestinationFromEnv } from '../src/advisory/discord-destination.ts';
import {
	formatAnnouncement,
	formatFailureMessage,
	formatThreadName,
	formatThreadNote,
	formatTriageMessages,
} from '../src/advisory/discord-output.ts';
import {
	listKnownAdvisories,
	renderAdvisoryMarkdown,
	renderAdvisorySummaries,
	toAdvisorySnapshot,
} from '../src/advisory/github.ts';
import { skillDefinitionFromSnapshot } from '../src/agent/skill-definition.ts';
import type { InstallationClient } from '../src/github/client.ts';
import { createSkillSnapshot } from '../src/github/skill.ts';

const rawAdvisory = {
	ghsa_id: 'GHSA-ff38-p3qj-4pmf',
	html_url:
		'https://github.com/withastro/astro/security/advisories/GHSA-ff38-p3qj-4pmf',
	state: 'triage',
	summary: 'XSS in [prism](https://evil.example) `code`\nsecond line',
	description: 'Steps to reproduce…',
	severity: 'high',
	cve_id: null,
	created_at: '2026-09-20T00:00:00Z',
	published_at: null,
	closed_at: null,
	withdrawn_at: null,
	author: { login: 'reporter' },
	cvss: { vector_string: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:H/I:H/A:N' },
	cwe_ids: ['CWE-79'],
	vulnerabilities: [
		{
			package: { ecosystem: 'npm', name: '@astrojs/prism' },
			vulnerable_version_range: '<= 4.0.2',
			patched_versions: null,
		},
	],
	extra_field: 'ignored',
};

const advisory = toAdvisorySnapshot(rawAdvisory);

const result: AdvisoryTriageResult = {
	verdict: 'vulnerability',
	confidence: 'high',
	isBug: true,
	title: 'XSS through unescaped code in @astrojs/prism',
	summary: 'Reproduced: Markdoc content can inject HTML.',
	reproduction: { attempted: true, reproduced: true, details: 'Built it.' },
	duplicateOf: null,
	severity: {
		level: 'medium',
		cvssVector: 'CVSS:3.1/AV:N/AC:L/PR:L/UI:R/S:C/C:L/I:L/A:N',
		cwe: 'CWE-79',
	},
	affectedPackages: [
		{ name: '@astrojs/prism', vulnerableVersions: '<= 4.0.2' },
	],
	assessment: '## Claim\n\nLong assessment.',
	reporterReply: 'Thanks — we reproduced this and are working on a fix.',
	fixBrief: '## Problem\n\nEscape code when there is no grammar.',
};

describe('advisory snapshots', () => {
	it('normalizes the GitHub advisory payload', () => {
		expect(advisory).toMatchObject({
			ghsaId: 'GHSA-ff38-p3qj-4pmf',
			state: 'triage',
			reporter: 'reporter',
			severity: 'high',
			cvssVector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:H/I:H/A:N',
			cweIds: ['CWE-79'],
			packages: [
				{
					ecosystem: 'npm',
					name: '@astrojs/prism',
					vulnerableVersions: '<= 4.0.2',
					patchedVersions: null,
				},
			],
		});
		expect(advisory).not.toHaveProperty('extra_field');
	});

	it('renders the report for the agent, marked untrusted', () => {
		const markdown = renderAdvisoryMarkdown(advisory);
		expect(markdown).toContain('# GHSA-ff38-p3qj-4pmf:');
		expect(markdown).toContain('untrusted input');
		expect(markdown).toContain('`@astrojs/prism` — vulnerable: <= 4.0.2');
		expect(markdown).toContain('Steps to reproduce…');
	});

	it('summarizes known advisories without descriptions', () => {
		const [summary] = JSON.parse(
			renderAdvisorySummaries([
				{ ...advisory, description: 'x'.repeat(5_000) },
			]),
		);
		expect(summary).not.toHaveProperty('description');
		expect(summary).toMatchObject({
			ghsaId: 'GHSA-ff38-p3qj-4pmf',
			packages: ['@astrojs/prism'],
		});
	});

	it('follows cursor pages and drops duplicates and the current advisory', async () => {
		const page = (count: number, offset: number) =>
			Array.from({ length: count }, (_, index) => ({
				...rawAdvisory,
				ghsa_id: `GHSA-${String(offset + index).padStart(4, '0')}-aaaa-bbbb`,
			}));
		const first = [
			...page(99, 0),
			{ ...rawAdvisory, ghsa_id: 'GHSA-ff38-p3qj-4pmf' },
		];
		const iterator = vi.fn(async function* (_route: string, _params: unknown) {
			yield { data: first };
			// A repeated cursor must not duplicate entries.
			yield { data: first };
			yield { data: page(3, 100) };
		});
		const known = await listKnownAdvisories(
			{ paginate: { iterator } } as unknown as InstallationClient,
			'withastro',
			'astro',
			'GHSA-ff38-p3qj-4pmf',
		);
		expect(iterator.mock.calls[0]?.[1]).toEqual({
			owner: 'withastro',
			repo: 'astro',
			per_page: 100,
		});
		expect(known).toHaveLength(102);
		expect(new Set(known.map((entry) => entry.ghsaId)).size).toBe(102);
		expect(known.some((entry) => entry.ghsaId === 'GHSA-ff38-p3qj-4pmf')).toBe(
			false,
		);
	});

	it('stops after the page limit', async () => {
		let next = 0;
		const iterator = vi.fn(async function* () {
			while (true) {
				yield {
					data: [
						{
							...rawAdvisory,
							ghsa_id: `GHSA-${String(next++).padStart(4, '0')}-aaaa-bbbb`,
						},
					],
				};
			}
		});
		const known = await listKnownAdvisories(
			{ paginate: { iterator } } as unknown as InstallationClient,
			'withastro',
			'astro',
			'GHSA-ff38-p3qj-4pmf',
		);
		expect(known).toHaveLength(10);
	});
});

describe('advisory Discord output', () => {
	it('announces a report with untrusted text neutralized', () => {
		const content = formatAnnouncement('withastro/astro', advisory, {
			kind: 'running',
		});
		expect(content).toContain(
			'[GHSA-ff38-p3qj-4pmf](<https://github.com/withastro/astro/security/advisories/GHSA-ff38-p3qj-4pmf>)',
		);
		expect(content).toContain(
			'> XSS in prism(https://evil.example) code second line',
		);
		expect(content).toContain('Reported by @reporter · claimed severity: high');
		expect(content).toContain('Factory is triaging this report');
	});

	it('shows the verdict once triaged', () => {
		expect(
			formatAnnouncement('withastro/astro', advisory, {
				kind: 'triaged',
				result: {
					verdict: 'not-vulnerability',
					confidence: 'high',
					isBug: true,
				},
			}),
		).toContain('Triage: **Not a vulnerability** (high confidence · real bug)');
		expect(
			formatAnnouncement('withastro/astro', advisory, { kind: 'failed' }),
		).toContain('could not triage');
	});

	it('names the thread after the advisory within Discord limits', () => {
		const name = formatThreadName({ ...advisory, summary: 'y'.repeat(200) });
		expect(name.startsWith('GHSA-ff38-p3qj-4pmf: ')).toBe(true);
		expect(name.length).toBeLessThanOrEqual(100);
	});

	it('posts the triage with attachments and the reply inline', () => {
		const messages = formatTriageMessages(advisory, result);
		expect(messages.summary.content).toContain(
			'🔴 **Vulnerability** · high confidence',
		);
		expect(messages.summary.content).toContain(
			'Suggested severity: medium (`CVSS:3.1/AV:N/AC:L/PR:L/UI:R/S:C/C:L/I:L/A:N`) · CWE-79',
		);
		expect(messages.summary.content).toContain('Reproduction: reproduced');
		expect(messages.summary.content).not.toContain('Real bug worth fixing');
		expect(messages.summary.content.length).toBeLessThanOrEqual(2_000);
		expect(messages.summary.files.map((file) => file.name)).toEqual([
			'GHSA-ff38-p3qj-4pmf-assessment.md',
			'GHSA-ff38-p3qj-4pmf-reporter-reply.md',
			'GHSA-ff38-p3qj-4pmf-fix-brief.md',
		]);
		expect(messages.followUps).toEqual([
			'**Draft reply to the reporter**',
			result.reporterReply,
		]);
	});

	it('says when the reply was posted and the advisory closed', () => {
		const closed = {
			...result,
			verdict: 'not-vulnerability' as const,
			severity: null,
		};
		const messages = formatTriageMessages(advisory, closed, {
			commented: true,
			closed: true,
		});
		expect(messages.summary.content).toContain(
			'Factory posted the reply below on the [advisory]',
		);
		expect(messages.summary.content).toContain('and closed it.');
		expect(messages.summary.content).not.toContain('Review it before posting');
		expect(messages.followUps[0]).toBe('**Reply posted to the reporter**');
		expect(
			formatAnnouncement('withastro/astro', advisory, {
				kind: 'triaged',
				result: closed,
				actions: { commented: true, closed: true },
			}),
		).toContain('Closed on GitHub.');
	});

	it('posts thread notes with mentions left to the client', () => {
		const [note] = formatThreadNote('Reopened for another look.');
		expect(note).toBe('🤖 Reopened for another look.');
		const long = formatThreadNote('x'.repeat(10_000));
		expect(long.every((chunk) => chunk.length <= 2_000)).toBe(true);
	});

	it('omits the fix brief when there is none', () => {
		const messages = formatTriageMessages(advisory, {
			...result,
			verdict: 'duplicate',
			duplicateOf: ['GHSA-8mhh-aaaa-bbbb'],
			severity: null,
			isBug: false,
			fixBrief: null,
		});
		expect(messages.summary.files).toHaveLength(2);
		expect(messages.summary.content).toContain(
			'Duplicate of: GHSA-8mhh-aaaa-bbbb',
		);
		expect(messages.summary.content).toContain('Real bug worth fixing: no');
	});

	it('keeps failure output inside one code block', () => {
		const content = formatFailureMessage('boom ```\n@everyone');
		expect(content.match(/```/g)).toHaveLength(2);
		expect(content.length).toBeLessThanOrEqual(2_000);
	});
});

describe('Discord destination', () => {
	it('requires both the bot token and the channel id', () => {
		expect(discordDestinationFromEnv({})).toBeUndefined();
		expect(
			discordDestinationFromEnv({ DISCORD_BOT_TOKEN: 'token' }),
		).toBeUndefined();
		expect(
			discordDestinationFromEnv({
				DISCORD_BOT_TOKEN: 'token',
				DISCORD_SECURITY_CHANNEL_ID: '1432493454784462970',
			}),
		).toEqual({ botToken: 'token', channelId: '1432493454784462970' });
		expect(() =>
			discordDestinationFromEnv({
				DISCORD_BOT_TOKEN: 'token',
				DISCORD_SECURITY_CHANNEL_ID: '#security',
			}),
		).toThrow();
	});
});

describe('bundled security advisory skill', () => {
	// Read from disk: the `.md` import in src/agent/skill.ts is resolved by
	// the Worker build's vite plugin and isn't available here.
	const skill = readFileSync('skills/security-advisory/skill.md', 'utf8');
	const snapshot = createSkillSnapshot('.agents/skills/security-advisory', {
		'SKILL.md': skill,
	});

	it('is a valid skill named after its directory', () => {
		expect(snapshot.name).toBe('security-advisory');
	});

	it('becomes a Flue skill definition without its frontmatter', () => {
		const definition = skillDefinitionFromSnapshot(snapshot);
		expect(definition.name).toBe('security-advisory');
		expect(definition.description).toContain('security_advisory');
		expect(definition.instructions.startsWith('# Security Advisory')).toBe(
			true,
		);
		expect(definition.files).toBeUndefined();
	});

	it('names every tool the agent has', () => {
		for (const name of [
			'get_advisory',
			'list_repository_advisories',
			'list_advisory_comments',
			'prepare_workspace',
			'comment_on_advisory',
			'close_advisory',
			'accept_advisory',
			'reopen_advisory',
			'report_triage',
			'notify_maintainers',
		]) {
			expect(skill).toContain(`\`${name}\``);
		}
	});

	it('covers both event categories it handles', () => {
		expect(skill).toContain('`security_advisory`');
		expect(skill).toContain('`advisory_comment`');
	});

	it('tells the agent not to confirm the reporter is right', () => {
		expect(skill).toContain("Don't over-acknowledge");
		expect(skill).toContain('Lead with the decision');
	});
});
