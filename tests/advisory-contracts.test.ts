import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import { advisoryTriageResultSchema } from '../src/advisory/contracts.ts';

const validResult = {
	verdict: 'not-vulnerability',
	confidence: 'high',
	isBug: true,
	title: 'Custom transition direction is not escaped in a selector',
	summary: 'Not a vulnerability: the value comes from the site author.',
	reproduction: { attempted: true, reproduced: false, details: 'Ran it.' },
	duplicateOf: null,
	severity: null,
	affectedPackages: [],
	assessment: '## Claim\n\nText.',
	reporterReply: 'Thanks for the report.',
	fixBrief: '## Problem\n\nThe selector is unquoted.',
};

describe('advisory contracts', () => {
	it('accepts a complete triage result', () => {
		expect(v.parse(advisoryTriageResultSchema, validResult)).toEqual(
			validResult,
		);
	});

	it('rejects malformed severity and duplicate references', () => {
		expect(() =>
			v.parse(advisoryTriageResultSchema, {
				...validResult,
				verdict: 'vulnerability',
				severity: { level: 'medium', cvssVector: 'AV:N', cwe: 'CWE-79' },
			}),
		).toThrow();
		expect(() =>
			v.parse(advisoryTriageResultSchema, {
				...validResult,
				verdict: 'duplicate',
				duplicateOf: ['not-a-ghsa'],
			}),
		).toThrow();
		expect(
			v.parse(advisoryTriageResultSchema, {
				...validResult,
				verdict: 'vulnerability',
				severity: {
					level: 'medium',
					cvssVector: 'CVSS:3.1/AV:N/AC:L/PR:L/UI:R/S:C/C:L/I:L/A:N',
					cwe: 'CWE-79',
				},
			}).severity?.level,
		).toBe('medium');
	});
});
