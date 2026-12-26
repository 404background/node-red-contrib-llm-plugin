# LLM Plugin for Node-RED

[![GitHub Sponsor](https://img.shields.io/static/v1?label=Sponsor&message=%E2%9D%A4&logo=GitHub&color=ff69b4)](https://github.com/sponsors/404background)
[![npm version](https://img.shields.io/npm/v/@background404/node-red-contrib-llm-plugin?style=flat-square)](https://www.npmjs.com/package/@background404/node-red-contrib-llm-plugin)
[![npm downloads](https://img.shields.io/npm/dm/@background404/node-red-contrib-llm-plugin?style=flat-square)](https://www.npmjs.com/package/@background404/node-red-contrib-llm-plugin)

LLM Plugin is a Node-RED sidebar extension for chatting with LLMs, generating/modifying flows, and importing results into the active tab.

## Demos

Click the image below to watch the video:
[![LLM Plugin screenshot](images/plugin.png)](https://youtu.be/Z8nCtEs4Ows)

With python-venv node:
[![LLM Plugin with python-venv node](images/with_python_venv.png)](https://youtu.be/WAAmw7IXev0)

With Dashboard 2.0:
[![LLM Plugin with Dashboard 2.0](images/with_dashboard.png)](https://youtu.be/HPYuoEL6y_o)

With Node-RED MCU (v0.5):
[![LLM Plugin with Node-RED MCU(v0.5)](images/v0.5_thumbnail.jpg)](https://youtu.be/bnRr9mLuTVQ)

## Install

Add from "Manage palette" or

```bash
npm install @background404/node-red-contrib-llm-plugin
```

Restart Node-RED after install.

Requires Node-RED 4.0 or later on Node.js 22 or later.

## Quick Start

1. Open the LLM Plugin sidebar.
2. Configure provider in Settings:
- Ollama: set URL (default `http://localhost:11434`)
- OpenAI: set API key (called through the current Responses API)
- Custom (OpenAI-compatible): set Base URL (e.g. `http://localhost:8080/v1`) and, if required, an API key. Use for llama.cpp, LM Studio, vLLM, LocalAI, or any other server speaking the OpenAI chat-completions API. **Reasoning** sets how long a reasoning model may think (`reasoning_effort`); a server that does not know the field is asked again without it.
3. Pick which flow tabs to include via the **flow selector** (check additional tabs in the dropdown to send them too). A new chat starts on the open flow; a chat you come back to — including the latest one when Node-RED restarts — brings back the flows it was working on.
4. Pick the mode: **Ask** reads the selected flows and explains them (it never proposes a flow), **Agent** changes them and applies the result.
5. Enter model and prompt.
6. Click **Send** to generate and/or apply the flow.

## Recommended Usage

It is highly recommended to add custom or non-core nodes to your flow before passing them to the LLM. Since the LLM does not inherently know the required properties of custom nodes, keeping a small sample flow in the active tab ensures it is sent as the *Current Open Flow*.
The model will then follow real node/property patterns from that sample instead of relying on fixed per-node prompt rules.

This covers **wiring as well as properties**. How many outputs a node has, and
what each one carries (stdout / stderr / status, …), lives in the node's editor
definition — not in the flow JSON — so it never reaches the model on its own. A
sample with every output already connected is what tells it, and is the
difference between three outputs wired one each and two links on the first one.

The demo video above shows this pattern with the
[python-venv](https://flows.nodered.org/node/@background404/node-red-contrib-python-venv)
node: a minimal inject → venv → debug flow kept in the active tab.

## Features

- **Two modes, two questions**: **Ask** is read-only — it is given your flow and asked to explain and diagnose it, so "why does this not fire?" comes back as "`inject_tick`'s `repeat` is empty" rather than as a flow to import. **Agent** is the one that builds, and applies what it builds.
- **Node names are links**: in either mode, a node the reply mentions is clickable — it switches to that tab and reveals the node on the canvas (config nodes open their edit dialog).
- **Chat history**: conversations are persisted on the server and can be loaded, deleted (several at once, or all), or continued across sessions.
- **Follow-ups**: a request carries up to three earlier turns of the same chat and what changed on the canvas since then, so "put the interval back" can be answered. Start a new chat to send only the current flow.
- **Checkpoint / Restore**: a snapshot of the flow is taken immediately before each import, and a per-message Restore button rewinds the workspace to that pre-edit state. It sits above the prompt it undoes, and **Apply Again** sits on the reply's schema block, so you can switch between the flow you had and the one the model proposed.
- **Custom system prompt**: add persistent instructions (preferred node types, coding style, language) via Settings.
- **Forgiving import**: the flow in a reply is found whether it is fenced or not and whatever prose surrounds it.
- **Edits are merges**: what the reply lists is added or updated, what it names under `delete` is deleted, and the rest of your flow is left alone — so a partial answer never rewrites the whole tab.
- **Tidy layout**: new and moved nodes land on the editor grid, so they line up when dragged: wires two squares long, sequences three squares apart, with or without group boxes.
- **Several sequences**: ask for several flows in one tab and you get several independent sequences (`flow` in the schema always means the tab). Group boxes stay yours: a new node wired into a boxed sequence joins that box.

## `llm-request` node

A node (palette category **llm-plugin**) so a flow can call an LLM without the
sidebar: `msg.payload` goes in, the reply comes out on `msg.payload`. Set a
provider, a model and, optionally, a system prompt on the node; API keys and
URLs come from the sidebar's Settings. The node does not edit flows — that is
the sidebar's job. An example is under **Import → Examples → llm-plugin**.
Details: [docs/en/llm-request.md](docs/en/llm-request.md) ([日本語](docs/jp/llm-request.md)).

## Documentation

This README covers install and usage. Everything else — how the plugin works and
why — lives in **[`docs/`](docs/README.md)**, with an English (`docs/en/`) and a
Japanese (`docs/jp/`) version of every page.

| Document | Covers | English | 日本語 |
|----------|--------|---------|--------|
| Design notes | Processing flow, rules, priorities, and the reasoning behind them | [en](docs/en/design.md) | [jp](docs/jp/design.md) |
| Architecture | Module-by-module guide, HTTP endpoints, security measures | [en](docs/en/architecture.md) | [jp](docs/jp/architecture.md) |
| Vibe Schema | The intermediate flow format the LLM reads and writes | [en](docs/en/vibe-schema.md) | [jp](docs/jp/vibe-schema.md) |
| Layout | Canvas layout engine, spacing rules, comment placement | [en](docs/en/layout.md) | [jp](docs/jp/layout.md) |
| `llm-request` node | The node a flow calls an LLM from, in full | [en](docs/en/llm-request.md) | [jp](docs/jp/llm-request.md) |
| Testing | The suites, what each one guards, the live LLM suites and accuracy runs | [en](docs/en/testing.md) | [jp](docs/jp/testing.md) |

One more, kept next to what it describes:

- Prompt templates: [`src/prompt_system.txt`](src/prompt_system.txt) (Agent — the Vibe Schema rules) and [`src/prompt_ask.txt`](src/prompt_ask.txt) (Ask — read the flow and explain it).

> **AI agents / contributors:** read [`docs/`](docs/README.md) before editing —
> start with *Design notes* (why the flow, rules and priorities are what they
> are) and *Architecture* (what each module does). Docs are consolidated there
> rather than scattered across `src/`, `src/core/` and `node/`; keep the `en/`
> and `jp/` versions in sync when you change either.

## Security Notice

### Agent mode executes what the model writes

Agent mode applies the model's reply to your canvas **without a confirmation step**. Generated flows can contain `function` nodes (arbitrary JavaScript in the Node-RED process) and `exec` nodes (arbitrary shell commands), and there is deliberately no node-type restriction — limiting what the model may build would defeat the feature.

So whoever controls the model's output controls what gets deployed. Point Agent mode only at an LLM endpoint you trust, and review the result on the canvas before you Deploy. Ask mode has no such property — it only returns text.

### Credentials and shared instances

Everything the plugin keeps — settings, chat history, and API keys (encrypted) — is in one folder, `<userDir>/llm-plugin`; removing it resets the plugin. API keys are masked in the UI and redacted from logs, replies are rendered as Markdown through DOMPurify (images become links, so nothing is fetched), and a stored key is never carried over to a new endpoint behind your back. With `adminAuth` enabled the plugin's endpoints require an authenticated editor session. Several people applying Agent edits to the same Node-RED at once is not supported yet ([#8](https://github.com/404background/node-red-contrib-llm-plugin/issues/8)).

When sharing your Node-RED user directory (Git, backups, environment exports), keep `llm-plugin/`, `flows_cred.json`, `.config.*.json` and `settings.js` out of the share.

Every measure and the reasoning behind it:
[architecture → Security measures](docs/en/architecture.md#security-measures)
([日本語](docs/jp/architecture.md#セキュリティ対策)).

### Tracing with Sentry (optional)

Off by default: nothing is sent unless you set it up. Install `@sentry/node` in
your Node-RED user directory and start Node-RED with `SENTRY_DSN` set, and each
request is recorded with
[Sentry Agent Tracing](https://docs.sentry.io/product/agents/): the model
call, tokens, and whether a flow was found in the reply. Prompts and replies are
recorded too, and they contain your flow; set `LLM_PLUGIN_SENTRY_RECORD_IO=0` to
leave them out.

## Notes

- This plugin is under active development.
- Model output quality varies by model and prompt.
- **Cloud / sandboxed Node-RED hosts** (e.g. enebular): chat history
  and flow checkpoints are persisted to `<userDir>/llm-plugin/` when
  that location is writable, and kept in memory only when it is not —
  nothing survives a restart in that case. The plugin never writes to
  its own install dir, so it loads cleanly on read-only plugin
  filesystems.

## Links

Please report issues at: [GitHub Issues](https://github.com/404background/node-red-contrib-llm-plugin/issues)

Node-RED [API Reference](https://nodered.org/docs/api/)

My article: [『Node-REDのプラグインを開発してみる　その2（LLM Plugin v0.4.0）』](https://404background.com/program/node-red-plugin-2/)

