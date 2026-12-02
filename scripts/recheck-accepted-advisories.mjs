#!/usr/bin/env node
/**
 * Re-check the stated precondition of every accepted advisory, against the registry.
 *
 * @remarks
 * Usage: `node scripts/recheck-accepted-advisories.mjs`
 *   Exits **non-zero** when any precondition no longer holds — i.e. when an advisory this repo
 *   suppresses has become fixable and the suppression should be retired.
 *
 * ## Why this exists
 *
 * `auditConfig.ignoreGhsas` makes `pnpm audit` print "All found vulnerabilities were already reviewed
 * and decided to be ignored". That is the right outcome for advisories that genuinely cannot be
 * fixed today — but it has a sharp edge, and the question that exposes it is why a **high** is being
 * hidden at all:
 *
 * 🔴 **Every justification is conditional on a dependency tree that moves, and nothing re-evaluates
 * the conditions.** A re-review trigger written as prose ("re-review when eslint moves to
 * minimatch 11") is one no gate evaluates. `pnpm audit` cannot tell you the premise expired —
 * suppression is exactly what stops it from mentioning the package at all. So without this script an
 * unfixable high in dev tooling would stay invisible on the day it became fixable, which is the moment
 * you most want to hear about it.
 *
 * ⚠ A suppression can also go inert (the lockfile stops resolving the vulnerable version) or outlive
 * its recorded trigger, and neither produces a failure on its own. **A dormant claim is not a checked
 * one.** This script is the instrument that makes each acceptance falsifiable.
 *
 * ## Why a script rather than a vitest guard
 *
 * It needs the network, which a vitest guard must not — so it is run by hand, and every Monday by
 * `.github/workflows/audit.yml`. The one precondition that needs **no** network (that no math
 * extension is enabled, which is what makes the KaTeX advisory unreachable) is ALSO asserted in
 * `tests/tooling/acceptedAdvisoryParity.test.ts`, because it is the only one a change inside this repo
 * can invalidate, and it is free to check there.
 *
 * 🟢 The division is deliberate: static preconditions are guarded continuously, registry preconditions
 * are re-checked weekly and on demand. Neither is left to memory.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Compare two dot-separated numeric versions.
 *
 * @remarks
 * Deliberately NOT a `semver` dependency. Every version this script compares is a plain `x.y.z`
 * release (e.g. `10.2.6`), `semver` is not a root dependency, and adding one to a supply-chain script
 * to parse three numbers would be its own small joke. Prereleases would need real semver — if one ever
 * appears here, that is the moment to take the dependency rather than to extend this.
 *
 * @param {string} left - A version string.
 * @param {string} right - A version string.
 * @returns {number} Negative when `left` sorts first, positive when `right` does, zero when equal.
 */
function compareVersions(left, right) {
	const l = left.split('.').map(Number);
	const r = right.split('.').map(Number);

	for (let i = 0; i < Math.max(l.length, r.length); i++) {
		const diff = (l[i] ?? 0) - (r[i] ?? 0);

		if (diff !== 0) {
			return diff;
		}
	}

	return 0;
}

/**
 * The subset of a registry manifest this script reads.
 *
 * @remarks
 * Declared rather than left implicit because `tsconfig.node.json` type-checks `scripts/**` with
 * `checkJs`, so `response.json()`'s `any` would otherwise spread untyped property access through every
 * precondition.
 *
 * @typedef {object} RegistryManifest
 * @property {string} version - The published version of the `latest` dist-tag.
 * @property {Record<string, string> | undefined} [dependencies] - Runtime deps, when the check needs them.
 */

/**
 * The `latest` dist-tag manifest for a package.
 *
 * @param {string} name - Package name, scoped names included.
 * @returns {Promise<RegistryManifest>} The parsed manifest.
 */
async function latestManifest(name) {
	const url = `https://registry.npmjs.org/${name.replace('/', '%2F')}/latest`;
	const response = await fetch(url);

	if (!response.ok) {
		throw new Error(`registry returned ${String(response.status)} for ${name}`);
	}

	return response.json();
}

/**
 * The names of the packages whose lockfile snapshot depends on `name`, sorted and deduplicated.
 *
 * @remarks
 * Local, no network: it reads `pnpm-lock.yaml`'s `snapshots` section, where each entry lists the
 * versions it resolved for its dependencies. A premise that names the callers of a vulnerable package
 * uses it to notice a new caller, whose options nobody has read yet.
 *
 * @param {string} name - The dependency to look for.
 * @param {(version: string) => boolean} [accepts] - Keeps only dependents whose resolved version passes.
 * @returns {string[]} The dependents' package names.
 */
function lockfileDependents(name, accepts = () => true) {
	const lockfile = readFileSync(join(ROOT, 'pnpm-lock.yaml'), 'utf8');
	const snapshots = lockfile.slice(lockfile.indexOf('\nsnapshots:\n'));
	const dependents = new Set();
	let current = '';

	for (const line of snapshots.split('\n')) {
		const entry = /^ {2}'?(?<key>@?[^@\s']+)@/u.exec(line);

		if (entry?.groups !== undefined) {
			current = entry.groups['key'] ?? '';
		} else if (line.startsWith(`      ${name}: `) || line.startsWith(`      '${name}': `)) {
			const resolved = line.slice(line.indexOf(': ') + 2).replace(/^'|\(.*$|'$/gu, '');

			if (accepts(resolved)) {
				dependents.add(current);
			}
		}
	}

	return [...dependents].sort();
}

/**
 * When a version was published, in milliseconds since the epoch.
 *
 * @remarks
 * It reads the package's full registry document, whose `time` map the `latest` manifest lacks. Only a
 * check that has found a fix calls it, so the larger documents are fetched rarely.
 *
 * @param {string} name - Package name, scoped names included.
 * @param {string} version - The published version.
 * @returns {Promise<number>} The publish time.
 */
async function publishedAt(name, version) {
	const response = await fetch(`https://registry.npmjs.org/${name.replace('/', '%2F')}`);

	if (!response.ok) {
		throw new Error(`registry returned ${String(response.status)} for ${name}`);
	}

	/** @type {{ time?: Record<string, string> }} */
	const document = await response.json();
	const published = Date.parse(document.time?.[version] ?? '');

	if (Number.isNaN(published)) {
		throw new Error(`the registry gives no publish time for ${name}@${version}`);
	}

	return published;
}

/**
 * pnpm's release-age quarantine, read from `pnpm-workspace.yaml`, in milliseconds.
 *
 * @remarks
 * A fix inside the quarantine cannot be installed yet (`pnpm install` refuses it), so it does not
 * expire an acceptance; it does on the day the quarantine ends.
 *
 * @returns {number} `minimumReleaseAge`, converted from minutes.
 */
function releaseAgeMs() {
	const minutes = /^minimumReleaseAge:\s*(?<minutes>\d+)\s*$/mu.exec(readFileSync(join(ROOT, 'pnpm-workspace.yaml'), 'utf8'));

	if (minutes?.groups === undefined) {
		throw new Error('pnpm-workspace.yaml sets no minimumReleaseAge');
	}

	return Number(minutes.groups['minutes']) * 60_000;
}

/**
 * The major version a dependency range starts at: 11 for `^11.0.5` or `~11.0.4`.
 *
 * @param {string} range - A range as a manifest declares it.
 * @returns {number} The first number in it, or `NaN` when there is none.
 */
function majorOf(range) {
	return Number(/\d+/u.exec(range)?.[0] ?? Number.NaN);
}

/**
 * The versions of `name` the lockfile resolves, sorted and deduplicated.
 *
 * @remarks
 * Local, no network: the keys of `pnpm-lock.yaml`'s `snapshots` section. A premise that rests on having
 * read a package's code holds only for the version that was read.
 *
 * @param {string} name - Package name, scoped names included.
 * @returns {string[]} The versions, e.g. `['0.2.0']`.
 */
function lockfileVersions(name) {
	const lockfile = readFileSync(join(ROOT, 'pnpm-lock.yaml'), 'utf8');
	const snapshots = lockfile.slice(lockfile.indexOf('\nsnapshots:\n'));
	const versions = new Set();

	for (const line of snapshots.split('\n')) {
		const entry = /^ {2}'?(?<key>@?[^@\s']+)@(?<version>[^(:'\s]+)/u.exec(line);

		if (entry?.groups !== undefined && entry.groups['key'] === name) {
			versions.add(entry.groups['version'] ?? '');
		}
	}

	return [...versions].sort();
}

/**
 * The packages that resolve minimatch 10, and how each moves to 11.
 *
 * @remarks
 * Each moves to minimatch 11 with its own next release, which its parents' ranges admit (typescript-estree
 * ships in lockstep with typescript-eslint). `via` and `from` name a package that moves only through a
 * parent's release allowing a major (none does here). Both minimatch acceptances read it.
 *
 * @type {Readonly<Record<string, { via?: string, from?: number }>>}
 */
const MINIMATCH_MOVES = {
	'@eslint/config-array': {},
	'@typescript-eslint/typescript-estree': {},
	eslint: {},
	'eslint-plugin-jsx-a11y-x': {},
	typedoc: {},
};

/**
 * Which packages resolve a minimatch older than a fix, and whether each can move to one.
 *
 * @param {string} patchedIn - The first fixed version, e.g. `11.0.1`.
 * @returns {Promise<{ installable: string[], quarantined: string[], unfixed: string[], unread: string[], vulnerable: string[] }>}
 *   The dependents on an older minimatch, those {@link MINIMATCH_MOVES} does not know, and, for the
 *   rest, whether their latest release is on minimatch 11 and past the quarantine.
 */
async function minimatchStatus(patchedIn) {
	const vulnerable = lockfileDependents('minimatch', (version) => compareVersions(version, patchedIn) < 0);
	const unread = vulnerable.filter((dependent) => !Object.hasOwn(MINIMATCH_MOVES, dependent));
	const quarantine = releaseAgeMs();
	/** @type {string[]} */
	const installable = [];
	/** @type {string[]} */
	const quarantined = [];
	/** @type {string[]} */
	const unfixed = [];

	for (const dependent of vulnerable) {
		const move = MINIMATCH_MOVES[dependent];

		if (move === undefined) {
			continue;
		}

		const owner = move.via ?? dependent;
		const latest = await latestManifest(owner);
		const range = latest.dependencies?.[move.via === undefined ? 'minimatch' : dependent];
		const label = move.via === undefined
			? `${dependent}@${latest.version} (minimatch ${range ?? 'dropped'})`
			: `${dependent} via ${owner}@${latest.version} (${dependent} ${range ?? 'dropped'})`;

		if (range !== undefined && !(majorOf(range) >= (move.from ?? 11))) {
			unfixed.push(label);
			continue;
		}

		const clears = (await publishedAt(owner, latest.version)) + quarantine;

		if (clears <= Date.now()) {
			installable.push(label);
		} else {
			quarantined.push(`${label}, installable from ${new Date(clears).toISOString().slice(0, 16)}Z`);
		}
	}

	return { installable, quarantined, unfixed, unread, vulnerable };
}

/**
 * The line a minimatch acceptance reports.
 *
 * @param {Awaited<ReturnType<typeof minimatchStatus>>} status - {@link minimatchStatus}'s result.
 * @param {string} patchedIn - The first fixed version.
 * @returns {string} What was found.
 */
function minimatchDetail(status, patchedIn) {
	return `minimatch < ${patchedIn} resolved for: ${status.vulnerable.join(', ') || 'none'}; `
		+ `no fix yet: ${status.unfixed.join(', ') || 'none'}; `
		+ `fixed, inside the quarantine: ${status.quarantined.join(', ') || 'none'}; `
		+ `fixed and installable: ${status.installable.join(', ') || 'none'}`;
}

/**
 * The accepted advisories and the PRECONDITION each acceptance rests on.
 *
 * @remarks
 * ⚠ This list is held to `auditConfig.ignoreGhsas` and to `SECURITY.md`'s table by
 * `tests/tooling/acceptedAdvisoryParity.test.ts` — all three must name the same GHSA set. Adding a
 * suppression without a precondition here fails that guard, which is the point: an acceptance with no
 * stated, checkable premise is the shape that rots.
 */
const ACCEPTED = [
	{
		// Static — no network. Mirrored in acceptedAdvisoryParity.test.ts, which runs continuously.
		check() {
			const config = readFileSync(join(ROOT, '.markdownlint-cli2.yaml'), 'utf8');
			const enabled = /^\s*(?:math|katex)\s*:/imu.test(config);

			return Promise.resolve({
				action: 'math is now enabled — KaTeX renders, so this acceptance no longer holds',
				detail: `.markdownlint-cli2.yaml ${enabled ? 'ENABLES a math/katex setting' : 'enables no math extension'}`,
				holds: !enabled,
			});
		},
		ghsa: 'GHSA-238p-pmpm-9mq7',
		premise: 'no math extension is enabled, so KaTeX never renders',
		severity: 'low',
	},
	{
		async check() {
			// Each dependent was read for `optimizationLevel`; none sets it, so each runs at the default 1.
			const status = await minimatchStatus('11.0.1');
			let action = `${status.unread.join(', ')} now resolve(s) minimatch 10 — check whether it sets optimizationLevel >= 2`;

			if (status.vulnerable.length === 0) {
				action = 'nothing in the lockfile resolves minimatch < 11.0.1 any more — retire this acceptance';
			} else if (status.installable.length > 0) {
				action = `upgrade ${status.installable.join(', ')}: past the quarantine and on minimatch 11. `
					+ 'Retire this acceptance once nothing resolves minimatch < 11.0.1';
			}

			return {
				action,
				detail: minimatchDetail(status, '11.0.1'),
				holds: status.vulnerable.length > 0 && status.unread.length === 0 && status.installable.length === 0,
			};
		},
		ghsa: 'GHSA-g3hv-75wg-m249',
		premise: 'every package resolving minimatch 10 has no release on 11 past the quarantine, and no caller in the lockfile sets optimizationLevel >= 2',
		severity: 'moderate',
	},
	{
		async check() {
			// The version of each dependent whose code was read for `minimatch.escape`: neither calls it.
			// eslint-plugin-jsx-a11y-x calls only `minimatch(name, pattern)`, and typedoc's file discovery
			// builds its patterns without escaping.
			/** @type {Record<string, string>} */
			const reviewed = { 'eslint-plugin-jsx-a11y-x': '0.2.0', typedoc: '0.28.20' };
			const status = await minimatchStatus('11.0.8');
			const unreviewed = status.vulnerable.filter((dependent) => lockfileVersions(dependent).join() !== reviewed[dependent]);
			let action = `${unreviewed.join(', ')} resolve(s) minimatch < 11.0.8 at a version nobody read — check whether it calls minimatch.escape`;

			if (status.vulnerable.length === 0) {
				action = 'nothing in the lockfile resolves minimatch < 11.0.8 any more — retire this acceptance';
			} else if (status.installable.length > 0) {
				action = `upgrade ${status.installable.join(', ')}: past the quarantine and on minimatch 11. `
					+ 'Retire this acceptance once nothing resolves minimatch < 11.0.8';
			}

			return {
				action,
				detail: `${minimatchDetail(status, '11.0.8')}; read for escape: ${status.vulnerable.map((dependent) => `${dependent}@${lockfileVersions(dependent).join('/')}`).join(', ') || 'none'}`,
				holds: status.vulnerable.length > 0 && unreviewed.length === 0 && status.installable.length === 0,
			};
		},
		ghsa: 'GHSA-c859-jr93-m5j4',
		premise: 'every package resolving minimatch < 11.0.8 is at the version read, none calls minimatch.escape, and none has a release on 11 past the quarantine',
		severity: 'moderate',
	},
];

const results = [];

for (const entry of ACCEPTED) {
	try {
		results.push({ entry, outcome: await entry.check() });
	} catch (error) {
		results.push({
			entry,
			outcome: {
				action: 'resolve the error above, then re-run — an unverifiable premise is not a held one',
				detail: `check could not run: ${error instanceof Error ? error.message : String(error)}`,
				holds: false,
			},
		});
	}
}

let expired = 0;

for (const { entry, outcome } of results) {
	const mark = outcome.holds ? '✓' : '✗';

	console.log(`${mark} ${entry.ghsa}  (${entry.severity})`);
	console.log(`    premise: ${entry.premise}`);
	console.log(`    checked: ${outcome.detail}`);

	if (!outcome.holds) {
		expired += 1;
		console.log(`    🔴 ACTION: ${outcome.action}`);
	}
}

console.log('');

if (expired > 0) {
	console.error(
		`✗ ${String(expired)} of ${String(ACCEPTED.length)} acceptance(s) no longer hold. Retire them from\n`
		+ '  `auditConfig.ignoreGhsas` in pnpm-workspace.yaml and from SECURITY.md, then re-run `pnpm audit`.',
	);
	process.exit(1);
}

console.log(
	`✓ all ${String(ACCEPTED.length)} acceptance(s) still hold. Update SECURITY.md's "Last reviewed" date.`,
);
