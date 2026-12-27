# Contributing

Thanks for your interest in contributing to vocs!

## Before you start

- Check the issue tracker and open pull requests to see whether the change is already being worked on, and comment on the issue to claim it before starting.
- For anything larger than a small fix - a new feature, a change to the config API, or a change that affects published output - open an issue first to agree on an approach. The roadmap describes where the project is heading.

## Development setup

vocs is a pnpm workspace. Install pnpm at the version pinned in the `packageManager` field of `package.json`, then install dependencies:

```sh
pnpm install
```

Commonly used commands:

| Command | Description |
| --- | --- |
| `pnpm build` | Build the package. |
| `pnpm dev:playground` | Run the playground site, used to develop against a docs site. |
| `pnpm docs:dev` | Run the vocs documentation site. |
| `pnpm docs:build` | Build the vocs documentation site. |
| `pnpm check` | Run Biome checks and apply fixes (`biome check --fix --unsafe`). |
| `pnpm check:types` | Type check the project (`tsc -b`). |
| `pnpm test` | Run the test suite (`vitest ./src`). |

Before opening a pull request, make sure checks and tests pass:

```sh
pnpm check && pnpm test
```

`pnpm check` also runs automatically as a `pre-commit` hook installed by `simple-git-hooks`.

## Changesets

Changes to published packages are released with changesets. Create a changeset for user-facing changes and commit the generated file alongside your change:

```sh
pnpm exec changeset
```

## Opening a pull request

- Target the default branch (`main`).
- Follow the commit and pull request title style used in this repository's history - Conventional Commits (for example `fix: ...`, `feat: ...`, `docs: ...`).
- Reference the issue the pull request addresses, for example `Closes #123`.
- Include how the change was verified.

Project conventions for automated contributors are also documented in `AGENTS.md`.
