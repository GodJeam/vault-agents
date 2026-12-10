# Contributing to Vault Agents

## Branches

- **`main`**: Stable releases only. Do not push or open Pull Requests directly against `main`.
- **`dev`**: Active development branch. Branch from `dev` and open Pull Requests against `dev`.

```bash
git switch dev
git pull origin dev
git switch -c feat/my-change   # or fix/*, perf/*, refactor/*, docs/*
```

## Setup & Commands

```bash
npm install
npm test        # Auto-discover and run all test/*.test.ts suites
npm run build   # Type-check (tsc --noEmit) and bundle main.js
npm run dev     # Watch build during development
```

`main.js` is gitignored and compiled automatically on release by GitHub Actions; never commit it.

To test inside Obsidian, copy `main.js`, `manifest.json`, and `styles.css` to `<vault>/.obsidian/plugins/vault-agents/`. To test the UI offline without real CLI tools installed, set an agent's **Binary path** in Settings to [`test/mock-cli.mjs`](test/mock-cli.mjs).

## Adding a New CLI Provider

1. Create `src/providers/<id>/runner.ts` (and `types.ts`) extending `BaseCliRunner` (`src/providers/base.ts`).
2. Define a `ProviderDescriptor` with its `effortConfig` strategy (`model-suffix`, `hash-variant`, `option`, or `none`) and any engine-specific `options`.
3. Register the provider factory in `BUILTIN_PROVIDER_FACTORIES` inside [`src/providers/index.ts`](src/providers/index.ts), add its defaults to `DEFAULT_ENGINE_CONFIGS` in [`src/core/settings.ts`](src/core/settings.ts), and add its brand SVG icon in [`src/shared/agentIcons.ts`](src/shared/agentIcons.ts).

## Conventions

- Follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `perf:`, `refactor:`, `docs:`, `test:`, `chore:`).
- Keep `BaseCliRunner` runtime utilities focused under `src/providers/shared/` and UI concerns split cleanly under `src/features/chat/` and `src/features/settings/`.
- Add new user-facing strings to `IT_TRANSLATIONS` in [`src/i18n/index.ts`](src/i18n/index.ts) (EN/IT key and placeholder parity is verified automatically by `npm test`).
- Add regression tests in the matching `test/*.test.ts` module (`core`, `runtime`, `providers`, `modelCatalog`, `ui`) or add a new `test/<domain>.test.ts` file (automatically discovered by `build/run-tests.mjs`).
