# Contributing

Thank you for helping. This repository holds the published `@gigamori/pi-*` packages.

## License of contributions

By opening a pull request you agree that your contribution is licensed under the MIT License,
the same license as the package you change (see the package's `LICENSE` and [LICENSE](LICENSE)).

## Before you open a pull request

Run the same checks as CI from the repository root (Node.js 24, pnpm as pinned in
`packageManager`, and [`uv`](https://docs.astral.sh/uv/) for the `llm-wiki` package):

```bash
pnpm install --frozen-lockfile
pnpm run build
pnpm run check:ci
pnpm run test
```

- `pnpm run check` rewrites files with Biome; `pnpm run check:ci` only reports.
- `pnpm run test` also runs the test comment policy (`scripts/check-test-comments.cjs`):
  test files carry no comments.

## What to leave to the maintainer

- Do not change `version` in any `package.json`. Releases are made by the maintainer.
- Avoid changing `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `.github/` and `scripts/ci/` unless
  the change is the point of the pull request; say so in the description when it is.

## How pull requests are merged

Pull requests are merged by squash after the `ci-gate` check passes.

## Security issues

Do not open a public issue. See [SECURITY.md](SECURITY.md).
