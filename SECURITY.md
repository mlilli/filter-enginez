# Security Policy

## Supported versions

Security fixes land on the **latest released version** of each `@filter-enginez/*` package only, with no back-porting to
older versions: pin a version you have reviewed, and upgrade to pick up fixes. While the major version is 0, a minor
release may also contain breaking changes; the changelog says what to change.

## Reporting a vulnerability

**Please do not open a public GitHub issue for security problems.** Public disclosure before a fix is available puts
every consumer at risk.

Report privately instead:

- **GitHub Security Advisories** — the "Report a vulnerability" button under this repository's **Security** tab, or
  directly at <https://github.com/mlilli/filter-enginez/security/advisories/new>. This is the preferred channel.
- **Email** — [security@filterenginez.com](mailto:security@filterenginez.com), or the author address in
  [`README.md`](./README.md) if that alias does not answer.

Please include the affected package and version (or commit), the runtime (browser, Node, Web Worker, edge), a minimal
reproduction or proof of concept, and the impact you believe it has.

## What to expect

This is a solo-maintained project, so there is no guaranteed response time, but security reports come first. You can
expect an acknowledgment, a good-faith assessment of severity, a fix once the problem is confirmed, and credit in the
advisory if you would like it (or anonymity if you prefer).

## Scope

In scope: the 13 `@filter-enginez/*` packages in this repository — the engine, its reactive and framework adapters, the
ESLint plugin, and the mock-data package — which is the code a consumer actually ships.

Out of scope here: the demo apps and the documentation site in
[`filter-enginez-examples`](https://github.com/mlilli/filter-enginez-examples). Problems confined to them are handled as
ordinary bugs in that repository, unless they reveal a defect in an engine package — then report it here, privately.

Also out of scope: the optional real wine dataset, which is third-party data that this project never distributes (see
[`NOTICE.md`](./NOTICE.md)).

## Dependency release age

A dependency version is installed here only once it is 7 days old. `minimumReleaseAge: 10080` in
[`pnpm-workspace.yaml`](./pnpm-workspace.yaml) makes pnpm refuse a younger version, both when it resolves one
(`pnpm add`, `pnpm update`, a Dependabot update) and when it verifies an existing lockfile (`--frozen-lockfile`
included). Dependabot's version updates wait the same 7 days (`cooldown.default-days` in
[`.github/dependabot.yml`](./.github/dependabot.yml)), so they never propose a version pnpm would refuse.
`tests/tooling/releaseAgeCooldown.test.ts` keeps the cooldown at least as long as the quarantine.

Dependabot security updates are not subject to the cooldown
([GitHub's `cooldown` reference](https://docs.github.com/en/code-security/dependabot/working-with-dependabot/dependabot-options-reference#cooldown-)),
but pnpm's quarantine still applies to them. So when the fix for an advisory is younger than 7 days, the security update
fails in its lockfile step and opens no pull request. A manual bump does not reach it either: asking for the exact
version fails with `ERR_PNPM_NO_MATURE_MATCHING_VERSION`, and a range resolves to the newest version that is old enough,
which predates the fix. To take the fix without waiting:

1. Exempt the exact patched version in `pnpm-workspace.yaml`, with a comment naming the advisory:

   ```yaml
   minimumReleaseAgeExclude:
     # GHSA-xxxx-xxxx-xxxx: fixed in 1.2.3
     - 'some-package@1.2.3'
   ```

   List one version, or a union of exact versions (`'some-package@1.2.3 || 1.2.4'`) when the fix needs two. pnpm rejects
   a range, and a bare package name would exempt every later release of the package too.

2. Install the patched version: `pnpm update some-package` for a direct dependency, or an `overrides` floor in
   `pnpm-workspace.yaml` for a transitive one. Commit the lockfile together with the exemption.
3. Delete the entry once the lockfile has moved past that version, or once the version is more than 7 days old, then run
   `pnpm install --frozen-lockfile`: it passes only if nothing in the lockfile still needs the exemption.

## Accepted advisories

A small set of advisories are deliberately suppressed from `pnpm audit` via `auditConfig.ignoreGhsas` in
[`pnpm-workspace.yaml`](./pnpm-workspace.yaml). Each sits on a development or build-tooling path; none is reachable from
the runtime code of a published package. Last reviewed 2026-12-01.

Suppressing an advisory hides it, including a high one, so each acceptance has a machine-checkable premise, and
something fails when that premise expires. Where an entry below says **no fix exists**, the latest published version of
the package is the vulnerable one: there is nothing to upgrade to, and an `overrides` pin cannot invent a release.

```bash
node scripts/recheck-accepted-advisories.mjs   # exits non-zero the day any premise below stops holding
```

Run it before a release and whenever `pnpm audit`'s counts change.
[`.github/workflows/audit.yml`](./.github/workflows/audit.yml) also runs it, after `pnpm audit`, every Monday, so a new
advisory or an expired premise fails a run without anyone asking. `tests/tooling/acceptedAdvisoryParity.test.ts` keeps
all three records — the suppression list, this table, and that script's preconditions — naming the same set, so an
acceptance cannot exist without a stated premise. It also asserts the one premise that needs no network: that
`.markdownlint-cli2.yaml` still enables no math extension, which is what makes the KaTeX advisory unreachable here.

| Advisory                                                                 | Package                | Path                                                                | Why it is accepted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------ | ---------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [GHSA-238p-pmpm-9mq7](https://github.com/advisories/GHSA-238p-pmpm-9mq7) | `katex` (low)          | `markdownlint-cli2 > markdownlint > micromark-extension-math` (dev) | **The vulnerable code never executes.** `.markdownlint-cli2.yaml` enables no math extension, so KaTeX renders nothing. Patched only in `>=0.18.2` against a resolved `0.16.47`, and in 0.x semver a minor bump is a breaking one — so an override would force a breaking change on a transitive dependency to fix a path that does not run.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249) | `minimatch` (moderate) | dev paths via `eslint-plugin-jsx-a11y-x` and typedoc                | **No installable fix yet, and no caller reaches the vulnerable code.** Patched only in `>=11.0.1` against a resolved `10.2.6`. eslint, `@eslint/config-array` and `@typescript-eslint/typescript-estree` are on minimatch 11; `eslint-plugin-jsx-a11y-x` and typedoc have no release on 11. minimatch 11 removed `Minimatch#matchOne`, which typedoc's file discovery calls, so an `overrides` pin to 11 would break `pnpm docs:api`. The pattern amplification runs only at `optimizationLevel` 2 or higher, which none of these callers sets (the default is 1), and every pattern comes from a committed config file. `@filter-enginez/eslint` brings `eslint-plugin-jsx-a11y-x` into a consumer's lint setup, and typescript-eslint, whose releases before 8.74.0 also resolve minimatch 10; the same holds there. The weekly recheck fails once any dependent has a release on minimatch 11 past the quarantine, or another package starts depending on it. |
| [GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4) | `minimatch` (moderate) | dev paths via `eslint-plugin-jsx-a11y-x` and typedoc                | **No installable fix yet, and no caller reaches the vulnerable code.** `minimatch.escape()` can return a pattern that matches more or less than the literal it was given. Patched only in `>=11.0.8` against a resolved `10.2.6`, for the same two dependents as GHSA-g3hv-75wg-m249, and the same `Minimatch#matchOne` removal rules out an override. Neither calls `escape`: `eslint-plugin-jsx-a11y-x` 0.2.0 calls only `minimatch(name, pattern)`, and typedoc 0.28.20 builds its patterns without it. `@filter-enginez/eslint` brings `eslint-plugin-jsx-a11y-x` into a consumer's lint setup; the same holds there. The weekly recheck fails once either resolves another version, any dependent has a release on minimatch 11 past the quarantine, or another package starts depending on minimatch 10.                                                                                                                                                   |

**Retired 2026-11-05:** `GHSA-vfj7-8cjw-p6xm` (`braces`). GitHub withdrew the advisory on 2026-10-23, so `pnpm audit` no
longer reports it and the entry suppressed nothing. It had been accepted because no fixed version existed.

**Retired 2026-10-13:** `GHSA-hp3w-g68c-fv3c` (`sprintf-js`). Its only path was `@changesets/cli` 2.x, through
`@manypkg/get-packages@1 > read-yaml-file > js-yaml@3 > argparse@1`. `@changesets/cli` 3 depends on
`@manypkg/get-packages@3`, which has no such chain, so this lockfile resolves no `sprintf-js` and the entry suppressed
nothing.

**Retired 2026-10-10:** `GHSA-rj75-hqrm-r3gf` (`postcss-selector-parser`). Its only path was the `examples-react-rtk`
demo app, which lives in the examples repository; this lockfile resolves no `postcss-selector-parser`, so the entry
suppressed nothing here. The examples repository overrides it to a patched 6.x.

**Retired 2026-10-07:** `GHSA-mh99-v99m-4gvg` (`brace-expansion`) and `GHSA-r4xh-jqrq-34v2` (`smol-toml`). Both had been
justified by a mistaken rule — that `pnpm audit` matches advisories against _declared_ ranges and so keeps reporting a
package an `overrides` pin has already patched. **It does not; pnpm 12 reads resolved versions.** Adding the `smol-toml`
override removed `1.8.0` from the lockfile outright and the advisory stopped matching. `brace-expansion` was inert for
the same reason: it resolves to `1.1.21` / `5.0.12`, with no reference to the vulnerable `1.1.14` / `5.0.6`.

The rule that follows: **an override that fully patches the tree needs no ignore at all.** An ignore is for exactly two
cases — no fix exists, or the vulnerable copy survives on a path an override cannot reach.

The `smol-toml` override itself was retired on 2026-11-30: `markdownlint-cli2` 0.24.2 depends on `smol-toml@1.9.1`, past
the fix.

**Retired 2026-10-04:** `GHSA-52cp-r559-cp3m` and `GHSA-h67p-54hq-rp68` (both `js-yaml`, via
`markdownlint-cli2 > js-yaml`). They were accepted because the patched `js-yaml >=4.3.0` dropped the default ESM export
`markdownlint-cli2` imported, and the recorded re-review trigger was "if `markdownlint-cli2` moves off the vulnerable
line". It did: `markdownlint-cli2@0.23.3` depends on `js-yaml@5.4.1`, outside the vulnerable range entirely, and on
`smol-toml@1.8.0`, which clears `GHSA-7w5x-hrqm-74c2` in the same bump.
