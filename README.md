<div align="center">

<img src="docs/assets/logo.png" alt="REA Studio logo" width="92" />

<h1>REA Studio</h1>

**A Windows reverse engineering workbench where every AI claim has to point at evidence.**

<p>
  <a href="https://github.com/ahmetselmancloud/rea-studio/releases/latest"><img src="https://img.shields.io/badge/version-1.6.0-27272c?style=flat-square" alt="Version 1.6.0" /></a>
  <img src="https://img.shields.io/badge/platform-Windows%20x64-0078D4?style=flat-square" alt="Windows x64" />
  <img src="https://img.shields.io/badge/Electron-45-47848F?style=flat-square" alt="Electron 45" />
  <img src="https://img.shields.io/badge/Node.js-22.13%2B-339933?style=flat-square" alt="Node 22.13+" />
  <img src="https://img.shields.io/badge/tests-222%20passing-3fb950?style=flat-square" alt="222 passing tests" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-lightgrey?style=flat-square" alt="MIT License" /></a>
</p>

### [**Download for Windows (v1.6.0)**](https://github.com/ahmetselmancloud/rea-studio/releases/latest)

[What's New](#whats-new-in-v16) · [Features](#features) · [Quick Start](#quick-start) · [LLM Backends](#llm-backends) · [Supported Targets](#supported-targets) · [Shortcuts](#keyboard-shortcuts) · [Security & Privacy](#security--privacy)

</div>

<br />

<p align="center">
  <img src="docs/assets/screenshot-workbench.png" alt="REA Studio with zlib1.dll open: function list on the left, disassembly of adler32_z on the right" width="100%" />
</p>

<br />

<table align="center">
  <tr>
    <td align="center" width="50%">
      <img src="docs/assets/screenshot-plan.png" alt="Investigation Plan and Module Sub-Chats" /><br />
      <sub><b>Investigation Plan</b> · module checklist and sub-chats</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/assets/screenshot-knowledge.png" alt="Knowledge and Code Center" /><br />
      <sub><b>Knowledge Center</b> · code, evidence, observations, and questions</sub>
    </td>
  </tr>
  <tr>
    <td align="center" colspan="2">
      <img src="docs/assets/screenshot-settings.png" alt="Settings with three themes: Obsidian, Light and Warm Sand" width="50%" /><br />
      <sub><b>Settings</b> · 3 themes, transparent sidebar, and tool auto-detection</sub>
    </td>
  </tr>
</table>

---

## Overview

REA Studio is a Windows desktop workbench for understanding software you are allowed to analyze. It pairs fast static analysis with an LLM agent connected to the `rea-agents` MCP server (207 tools), and keeps every claim tied to collected evidence.

> **Language:** the app is available in English and Turkish. It follows your system language; change it in Settings → Appearance. The English interface is not in the v1.6.0 download yet: run from source to use it.

The interface is built as a calm, minimalist Windows desktop application: an integrated frameless titlebar with theme-matched window controls, collapsible Target (`Ctrl+B`) and Inspector panels, a 2-segment **Deep / Clean Room** mode switcher, a unified Engine Status popover, **3 visual themes** (*Obsidian Dark*, *Light*, *Warm Sand*) with an optional frosted transparent sidebar, and automatic external tool detection & release update checking.

## What's New in v1.6

- **`rea-core.exe` (Rust):** PE parsing, indexing and disassembly run in a separate, memory-limited process. On a 365 MB `msedge.dll` it indexes about 4.7 million references while the UI thread never blocks for more than 26 ms.
- **Checked against objdump:** calls, import calls, tail calls and leaf functions match `objdump` exactly on the first 512 KB of code in 8 test binaries.
- **Evidence gates with one repair turn:** an answer that fails the checks is corrected once. If it still fails, it is labelled a hypothesis.
- **Tool approval:** once the agent has read data from a target, any tool that is not read-only needs your approval.
- **Safer storage:** project data lives in its own database with daily backups. Indexes and caches are separate and can be rebuilt.
- **Persistent Ghidra:** one JVM stays open per target, so repeat decompiles take milliseconds instead of seconds.

Measure it yourself with `npm run eval` (needs `objdump`) and `node scripts/scale-benchmark.mjs`. The eval covers the tools and evidence gates, not the language model.

## Features

### 3-Tier Fast Deep Analysis

Start with instant answers and escalate only when needed: `PE < 1s → Rizin 3–8s → Targeted Ghidra`.

| Tier | Engine | What you get |
|---|---|---|
| 1 | Built-in PE analyzer (< 1s) | PE32/PE32+ metadata, entropy and packer detection, imports/exports, full ASCII and UTF-16LE string scan, x86 VA XREF scan |
| 2 | Rizin (3–8s) | One-click `aa;aac` analysis with a persistent SHA-256 disk cache |
| 3 | Targeted Ghidra | Fallback for deep targets, run with `MAXMEM=6G` |

### Investigation Plan & Module Sub-Chats

Break a large binary or app into a persistent module checklist. Excluded areas such as billing and licensing are skipped automatically. Run each module in its own sub-chat tab, either manually or sequentially with **Autopilot**.

### Clean Room & Deep Modes

- **Clean Room** blocks source and decompile tools. The agent relies strictly on observed UI, screenshots, and notes.
- **Deep** enables full binary and source inspection.

### Rebuild Studio

Follow the `Study → Spec → Build` flow. REA Studio generates a structured `SPEC.md` from verified evidence, then scaffolds a fresh original project through your connected coding CLI: `Claude Code`, `OpenCode`, `Codex`, or `Gemini`.

### Evidence Ledger, Verification Gate & Anti-Hallucination

Claims are checked against collected code and observation evidence.

- Conflict detection across evidence
- XREF, flow, and constant extraction
- OCR screenshot annotation
- Export to Markdown, CSV, and JSON

## LLM Backends

Six backend categories, configured from Settings.

| Category | Examples | Notes |
|---|---|---|
| Embedded Local GGUF | `llama-server` | Any GGUF model; found automatically in LM Studio, or pick the files yourself |
| Local OpenAI-Compatible Servers | LM Studio, Ollama, `llama.cpp`, vLLM | Point at any local OpenAI-style endpoint |
| Strata Local Server | Strata | Auto port and model discovery via `/api/serving`; never closes Strata |
| Cloud OpenAI-Compatible APIs | OpenAI, Anthropic, OpenCode Zen, OpenRouter, DeepSeek, Groq, Mistral, xAI, Google Gemini | Live **Fetch Models** picker (`/v1/models`), Bearer auth |
| Local Subscription Proxies | CLIProxyAPI, LiteLLM | Route subscription access through a local proxy |
| CLI & Subscription Engines | OpenCode CLI (2.0 or newer), Claude Code CLI, Gemini CLI, Codex CLI | Zero local VRAM overhead, live model dropdown |

## Supported Targets

| Target | Details |
|---|---|
| Windows executables | `.exe` / `.dll` (C/C++/Go/Rust) |
| Electron apps | `app.asar` / JavaScript |
| Unity .NET | `Assembly-CSharp.dll` |
| Running Windows processes | Attach to live processes |
| Android via ADB | Package browser, foreground capture, APK pull, IL2CPP, React Native Hermes, DEX/JADX |

## Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl+1` | Inspect |
| `Ctrl+2` | Investigation Plan |
| `Ctrl+3` | Code & Evidence Center |
| `Ctrl+4` | Rebuild Studio |
| `Ctrl+B` | Toggle Left Target Sidebar |
| `Ctrl+,` | Settings |
| `Esc` | Close active modal / popover |

## Quick Start

**Requirements:** Windows 10/11 (x64) and one model source: LM Studio, a llama.cpp `llama-server.exe` with a GGUF model, an API, or one of the CLIs above. Building from source also needs Node.js 22.13+.

### Option A: Download the release

1. Download `REA-Studio-v1.6.0-win32-x64.zip` from the [latest release](https://github.com/ahmetselmancloud/rea-studio/releases/latest).
2. Extract the archive.
3. Run `REA Studio.exe`. The build is not code-signed, so Windows SmartScreen may warn you.

### Option B: Run from source

```bash
git clone https://github.com/ahmetselmancloud/rea-studio.git
cd rea-studio
npm install
npm run build:core   # needs Rust; builds native/rea-core
npm start
```

Run the test suite (222 automated tests) and build a package:

```bash
npm test
npm run package
```

## Tech Stack

- **Shell:** Electron 45
- **Runtime:** Node.js 22.13+ (ESM, `node:sqlite`)
- **Agent tooling:** `rea-agents` MCP (207 tools)
- **Analysis core:** Rust (`native/rea-core`)
- **Storage:** SQLite + FTS5
- **Quality:** 222 automated tests (`npm test`), 60-question ground-truth eval (`npm run eval`)

## Security & Privacy

- **Local-first:** all data is stored in local SQLite databases. If you pick a cloud model or CLI engine, the prompts, including code excerpts, go to that provider.
- **Settings stay yours:** `config/user-settings.json` is gitignored and excluded from packaged releases.
- **No telemetry.**
- **Use it lawfully:** only analyze software you own or have permission to inspect.

## License

Released under the [MIT License](LICENSE).

<div align="center">
<sub>Feedback and bug reports are welcome in <a href="https://github.com/ahmetselmancloud/rea-studio/issues">Issues</a>.</sub>
</div>
