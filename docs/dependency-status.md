# Dependency status

Run `pnpm audit` to check the lockfile against current advisories. Run `pnpm peers check`
to check peer versions.

## Outstanding findings

- **vue3-gettext 4.0.1:** its extraction CLI bundles older glob/matcher code that lockfile
  overrides cannot replace. Office Home does not use that CLI. This finding is outside npm's
  lockfile advisory count.
- **Peer versions:** focus-trap 8 versus focus-trap-vue's 7 range, TypeScript 6 versus federation
  DTS's 4/5 range, and Tiptap table-of-contents 3.33 versus host core/pm 3.31.3 remain unaligned.
  Passing builds do not establish compatibility for every affected path.

## Audit history

On 2026-12-02, the lockfile updated [minimatch](https://github.com/advisories/GHSA-cf2h-pxjq-68xw)
to 11.0.8, [ws](https://github.com/advisories/GHSA-37g9-w4hg-h9qr) to 8.23.0 in the federation
DTS plugin and happy-dom, and [fast-xml-parser](https://github.com/advisories/GHSA-7cfw-w2rf-f3jc)
to 5.12.1 in the OpenCloud web client and WebDAV. The npm Bulk Advisory API returned zero
advisories for all 563 package and version pairs in this lockfile. Check the dependencies
in the installed OpenCloud host separately because the host supplies its own shared SDK.

On 2026-12-01, the beta 7 lockfile updated the ESLint dependency
[cross-spawn](https://github.com/advisories/GHSA-ghv9-86vm-4v8m) to 7.1.0 and the
[glob](https://github.com/advisories/GHSA-qxr8-q827-836c) dependency of js-beautify and
vue3-gettext to 14.0.6. The npm audit reported zero advisories for the 564 locked entries.

On 2026-11-18, a direct query to the npm Bulk Advisory API for 564 package and version pairs
in the lockfile returned one advisory for picomatch 4.0.7. GitHub withdrew the
[picomatch advisory](https://github.com/advisories/GHSA-fc5q-39xc-vjpf) on the same date.
The [beta 5 dependency audit](https://github.com/phillip9933/opencloud-office-home/actions/runs/44653632456)
passed on 2026-11-20.

The 2026-11-12 `pnpm audit` reported one low-severity finding for deepmerge 4.3.1 and no
critical, high or moderate findings. GitHub withdrew the advisory on 2026-11-16.
[GitHub Advisory Database](https://github.com/advisories/GHSA-gcqx-w48m-w2h4)

Lockfile advisory counts cover dependencies named in the lockfile. Review bundled dependency
code and the installed OpenCloud and editor services separately.

## Dependency maintenance

OpenCloud SDK packages are pinned to 8.2.1. Overrides in
`pnpm-workspace.yaml` replace vulnerable transitive resolutions. Remove an override when its
parent provides a suitable version, then run `pnpm check:dependencies` and the affected checks.
Coordinate host-owned runtime upgrades with the OpenCloud version in use.

The Renovate configuration groups OpenCloud SDK updates for review before a pull request.
It also groups the Playwright test runner with its CI browser image. Check both workflows
when changing Playwright. Review the lockfile and run the browser tests before merging.
The validation workflow also checks the lockfile for new advisories each week.
