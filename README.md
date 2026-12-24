<p align="center">
  <img src="assets/banner.png" alt="Conduit — Connect local AI CLI agents directly to your vault" width="100%">
</p>

<p align="center">
  <a href="https://obsidian.md/plugins?id=vault-agents"><img src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fobsidianmd%2Fobsidian-releases%2Fmaster%2Fcommunity-plugin-stats.json&amp;query=%24%5B%22vault-agents%22%5D.downloads&amp;label=Obsidian%20downloads&amp;style=flat-square&amp;labelColor=1E1A33&amp;color=7552E6" alt="Obsidian downloads"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-GPL--3.0-7552E6?style=flat-square&amp;labelColor=1E1A33" alt="GPL-3.0 License"></a>
  <a href="https://hub.xerj.org/contributors/GodJeam/badge.svg"><img src="https://hub.xerj.org/contributors/GodJeam/badge.svg" alt="XERJ Corpus Hub contributor"></a>
</p>

# Conduit

An **Obsidian** desktop plugin that connects local AI CLI agents (**Antigravity**, **OpenCode**, **Codex**, **Hermes Agent**, and **Pi**) directly to your vault. Chat with agents, attach vault notes or documents, approve live tool permissions, inspect tool calls, and manage sessions without leaving Obsidian.

## Features

- **Multi-agent switching**: Switch between **Antigravity (`agy`)**, **OpenCode (`opencode`)**, **Codex (`codex`)**, **Hermes Agent (`hermes`)**, and **Pi (`pi`)** via `/agent` or the chat composer.
- **Instant Model picker & separate Effort selector**: Open `/model` immediately from the persistent model catalog cache with non-blocking background refresh, grouped base models (including Antigravity Orchestrators), context-window badges, OpenCode `/api/model` and Codex `models_cache.json` fast-path discovery, and a dedicated **Effort** chip showing only valid levels for the active model.
- **Live activity, tool inspection & interactive permissions**: Throttled smooth streaming responses, collapsible reasoning blocks, tool steps with expandable inputs/outputs, interactive multi-choice prompts, and live interactive tool permission approval cards via Antigravity ACP (`agy acp --stdio`) and Codex app-server (`codex app-server --stdio`) when auto-approve is off.
- **Vault integration**: `/` commands (`/agent`, `/model`, `/new`, `/note`, `/attach`, `/stats`, `/pin`, `/rename`, `/prompt`), `@` vault file attachments, `!` quick actions, saved prompt templates, and Command Palette actions (send selection, use/analyze current note).
- **Document conversion**: Optional PDF, Word, and Excel conversion to Markdown via [anydoc](https://github.com/firecrawl/anydoc) (hosted OCR is off by default).
- **Session & context tracking**: Independent chat tabs, cached per-provider session listing, local session titles, live context usage bar, token/cost stats (`5h`, `week`, `month`), and optional auto-continuation by summary when context reaches 92%.
- **Secure defaults**: Auto-approve off, hosted OCR off, remote media and remote `<style>` rules neutralized in replies while preserving normal links, credential redaction on errors and tool I/O details, and bounded local history.

## Requirements

- **Obsidian** desktop **1.5.0+** (Windows, macOS, Linux).
- At least **one** supported CLI installed on your `PATH`:

| CLI | Binary | Minimum | Tested | Notes |
| --- | --- | --- | --- | --- |
| **Antigravity** | `agy` | 1.3.x | 1.5.26 | Google AI Pro subscription (`agy acp --stdio` with `stream-json` fallback; supports Orchestrators & live permission prompts). |
| **OpenCode** | `opencode` | 2.x | 2.0.29 | OpenCode 2.x JSON stream, `/api/model` fast-path & local DB/API (`1.x` not supported). |
| **Codex** | `codex` | 0.150+ | 0.177.4 | OpenAI Codex CLI (`codex app-server --stdio` with `codex exec --json` fallback; supports live command/file approval prompts & local SQLite threads). |
| **Hermes Agent** | `hermes` | 0.22+ | 0.22.5 | Nous Research CLI (`--format stream-json`). |
| **Pi Coding Agent** | `pi` | 0.60+ | 0.68.0 | `@mariozechner/pi-coding-agent` (`--print --mode json`). |

- **[sqlite3](https://sqlite.org/)** on your `PATH` (used for Antigravity, OpenCode, Codex, and Hermes session/token lookups).
- **[anydoc](https://github.com/firecrawl/anydoc)** *(optional, for PDF/Office attachments)*: `npm install -g @firecrawl/anydoc`.

## Installation

### Obsidian Community Plugins (Recommended)

1. Open **Settings → Community plugins → Browse** in Obsidian.
2. Search for **Conduit**, click **Install**, and **Enable**.

### From Source

```bash
git clone https://github.com/GodJeam/vault-agents.git
cd vault-agents
npm install
npm run build
```

Copy `main.js`, `manifest.json`, and `styles.css` into `<vault>/.obsidian/plugins/vault-agents/` *(the plugin keeps its original `vault-agents` ID for seamless updates)* and enable **Conduit** in Obsidian.

## Usage

1. Click the **Conduit** ribbon icon or run **Open Conduit chat** from the Command Palette.
2. Pick an agent, base model, and reasoning effort from the composer chips (or configure CLI paths and defaults in **Settings → Conduit**).
3. Type `/` for commands, `@` to attach vault files, or `!` for quick actions. Use **Test connection** in Settings if a CLI is not on your default `PATH`.

## Privacy & Data Handling

Conduit runs locally inside Obsidian without telemetry, analytics, or its own network client; model traffic goes exclusively through your configured CLI tools.

- **Chat history**: Saved in plain text in `<vault>/.obsidian/plugins/vault-agents/data.json` (default cap: 50 sessions or 5 MB; active and pinned sessions are kept). You can disable persistence under **Settings → Conduit → Chat history → Save chat history in the vault** so sessions stay in memory only. Note that synced vaults will also sync `data.json`.
- **Notes & attachments**: Sent prompts, attached files, and note context are forwarded to the active CLI and its configured AI provider. Documents are converted locally by `anydoc` (with a 60s timeout); enabling **Send documents to hosted OCR** uploads scanned files to Firecrawl Parse (off by default). Cached conversions live in a per-user `$TMPDIR/vault-agents-anydoc-<uid>` directory on POSIX (`$TMPDIR/vault-agents-anydoc` on Windows, `0700` directory, `0600` files) and expire after 24 hours.
- **Process environment**: Spawned CLIs inherit Obsidian's environment so existing CLI authentication and proxy settings work.
- **Local agent databases**: Session listing, token stats, rename, and delete read or use the CLI databases for Antigravity, OpenCode, Codex, and Hermes. **Database self-cleanup** is manual-only and creates a WAL-safe `opencode.db.bak` snapshot (via SQLite `VACUUM INTO`, with file-copy fallback) before pruning oversized parts.
- **Permissions & remote media**: **Auto-approve permissions** is disabled by default; enable it only in trusted vaults. Remote images, media, and remote CSS imports in agent replies are neutralized to prevent silent third-party requests while keeping normal and reference-style links clickable.

## Project Structure

```text
assets/                   # Brand logo, monochrome Obsidian icon, README banner & social preview
src/
├── core/                 # Domain types, settings migration, provider descriptors, registry, model catalog & redaction
├── providers/
│   ├── shared/           # Binary resolver, process execution, SQLite, document conversion & history helpers
│   ├── base.ts           # BaseCliRunner facade composing shared runtime helpers
│   ├── index.ts          # Single registration point (registerBuiltinProviders)
│   └── <provider>/       # Antigravity (ACP + stream-json), OpenCode, Codex (app-server + exec), Hermes, Pi runners
├── features/
│   ├── chat/             # ChatView, TurnRunner, selector/session controls, bubbles, permission/question/step widgets
│   └── settings/         # Modular SettingsTab (agent, general, prompts sections)
├── shared/               # Instant model/agent/file pickers, SVG brand icons & modals
├── i18n/                 # English and Italian translations
└── main.ts               # Plugin entry point & Obsidian commands
test/
├── fixtures/             # Recorded NDJSON stream fixtures
├── helpers.ts            # Shared test hosts, collectors & DOM mocks
├── mock-cli.mjs          # Offline mock CLI for testing without real binaries
└── *.test.ts             # Auto-discovered parallel unit & end-to-end test suites (npm test)
```

## Contributing

Development happens on the `dev` branch. Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a Pull Request.

## License

GPL-3.0 (see [LICENSE](LICENSE)).
