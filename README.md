<div align="center">

<img src="docs/assets/logo.png" alt="Decompile Studio logo" width="84" />

<h1>Decompile Studio</h1>

**Ask an AI what a Windows program does, and see the code behind every answer.**

A free, open-source AI reverse engineering workbench for EXE, DLL, .NET, Android and Electron apps.<br />Use a local model to keep your code on your PC, or connect a cloud one.

<p>
  <a href="https://github.com/ahmetselmancloud/decompile-studio/releases/latest"><img src="https://img.shields.io/github/v/release/ahmetselmancloud/decompile-studio?style=flat-square&color=27272c&label=release" alt="Latest release" /></a>
  <img src="https://img.shields.io/badge/Windows-x64-27272c?style=flat-square" alt="Windows x64" />
  <img src="https://img.shields.io/badge/tests-374%20passing-27272c?style=flat-square" alt="374 passing tests" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-27272c?style=flat-square" alt="MIT License" /></a>
</p>

### [**Download for Windows**](https://github.com/ahmetselmancloud/decompile-studio/releases/latest)

[How it works](#how-it-works) · [Simple mode](#simple-mode) · [New in 2.0](#new-in-20) · [Numbers](#measured-not-promised) · [Workbench](#workbench) · [Features](#features) · [Quick start](#quick-start) · [Models](#models) · [Privacy](#security-and-privacy)

**Türkçe:** Uygulamanın arayüzü Türkçe, sorularını Türkçe sorabilirsin. [Türkçe tanıtım →](README.tr.md)

</div>

<br />

<p align="center">
  <img src="docs/assets/demo.gif" alt="Decompile Studio shows the pseudocode of a function in a small DLL, the model explains how the hidden note is decrypted, and a click on the XOR address in the answer highlights that line in the code" width="100%" />
</p>

<p align="center"><sub>Real recording of v2.0.1 with a 31B model. The 47-second wait is sped up. The answer matches the <a href="examples/secret-note/secret_note.c">source code</a> of the example.</sub></p>

> Decompile Studio was called REA Studio until v1.6.2. It is an independent project. It uses the open-source [`rea-agents`](https://github.com/morluto/rea) package but is not affiliated with or endorsed by the REA team. Download it only from [this repository](https://github.com/ahmetselmancloud/decompile-studio/releases).

## How it works

1. **Open a program.** A built-in analyzer lists its functions, strings and imports, usually in under a second.
2. **Ask in plain language.** The model looks up functions, reads the disassembly and follows references with read-only tools.
3. **Check the answer.** Addresses, numbers and names in the answer are compared with the code that was read. Anything that is not found there is marked as unverified. Click an address in the answer to open that line.

It explains the code; it does not give you back the original source files.

The check has a limit: it shows that a number or name really appears in the code, not that the explanation is right. For that, turn on the optional reviewer: a second pass by a larger model that looks for statements the code contradicts and shows the line.

<p align="center">
  <img src="docs/assets/screenshot-answer.png" alt="A finished answer that gives an address for each step, next to the matching line of pseudocode" width="100%" />
</p>

## Simple mode

**New in 2.0.5.** Can't read code? Switch to **Simple** in the title bar and drop a program on the window. The app reads the file, without running it, and answers four questions in plain sentences: can it connect to the internet, delete or move files, start together with Windows, and run other programs?

<p align="center">
  <img src="docs/assets/screenshot-simple.png" alt="Simple mode on curl.exe: it can connect to the internet and delete or move files, and the evidence panel marks the MoveFileExW call in the code" width="100%" />
</p>

- **Every finding has its evidence.** Click it to see the line of code, or open the same place in Expert mode.
- **No AI model needed.** The list comes straight from the file.
- **It says so when it cannot tell.** If most of the file is packed, or the program is written in Go or is a .NET launcher, the answer is "we could not tell" instead of "no".

It shows what a program is able to do, not whether it is safe. It covers programs compiled for Windows; asking questions still happens in Expert mode, which stays the default.

## New in 2.0

**See what really changed between two versions of a program.** Pick the old file, and Decompile Studio matches the functions of both versions, even when they moved or have no names. Open any of them to read the change line by line. No source code or debug symbols needed.

<p align="center">
  <img src="docs/assets/screenshot-diff.png" alt="Line-by-line assembly diff of compressBound between zlib 1.3.1 and 1.3.2: the new version calculates in 64-bit registers and caps the result at 0xFFFFFFFF" width="100%" />
</p>

<p align="center"><sub>zlib 1.3.1 → 1.3.2, compared in v2.0.0. The new <code>compressBound</code> calculates in 64 bits and caps the result at <code>0xFFFFFFFF</code>, so a very large size can no longer wrap around to a small one.</sub></p>

- **Your notes move with you.** Carry the names and notes you confirmed over to the new version.
- **Follow a call into the next DLL.** Links now cross file borders: DLL to DLL, Java to native code, .NET to native code, and Electron add-ons.
- **Write a spec, then rebuild.** Clean Room turns verified observations into `SPEC.md` and hands only that to your coding CLI, without the decompiled code.
- **Lighter on big files.** The index of a 365 MB DLL is 14% smaller than before (816 → 700 MB).

Everything else is in the [release notes](https://github.com/ahmetselmancloud/decompile-studio/releases/tag/v2.0.0).

## Measured, not promised

| | |
|---|---|
| **60 / 60** | questions about a Windows system DLL answered correctly by the code index, checked against `objdump` |
| **828,000 functions** | and 4.7 million references indexed from one 365 MB file, `msedge.dll`. The function list is ready in about 5 seconds, the full scan in under 50 |
| **99.2%** | of the imports between the 135 programs and DLLs of Git for Windows traced from the function that calls to the function it reaches (14,671 of 14,789) |
| **0.5 seconds** | to index the old zlib and compare 306 functions with the new one |
| **406 tests** | run before the release: 374 in JavaScript, 32 in Rust |

<sub>Measured on one Windows 11 PC; your times will differ. The 60 questions test the index, not the AI model. You can repeat that test with <code>npm run eval</code>.</sub>

## Workbench

In EXE and DLL files, every view follows the same address. Click a line of pseudocode and the matching assembly lights up; double-click a name to go there, then step back with `Alt+Left`.

<p align="center">
  <img src="docs/assets/screenshot-workbench.png" alt="The function compress2_z from zlib 1.3.2 in the workbench: a call graph on top, pseudocode below it, and the matching assembly lines highlighted" width="100%" />
</p>

- **Find anything:** `Ctrl+P` searches functions, strings, addresses and your notes together.
- **Follow references:** `X` lists the callers, callees, imports and strings of the current function.
- **Compare versions:** open the diff tab and pick the old file.
- **Keep your work:** names (`N`) and notes (`;`) stay when the file is indexed again. A name suggested by the AI is used only after you accept it.

Pseudocode needs [Ghidra](https://github.com/NationalSecurityAgency/ghidra); without it the workbench shows assembly. The assembly view covers x86/x64 EXE and DLL files; `.so` files have pseudocode, references and the graph.

## Features

| | |
|---|---|
| **Fast on big files** | A Rust core does the heavy scanning in the background, so you can start reading while a large file is still being indexed. |
| **Version diff** | Functions are matched by normalized body hash, symbol name and structure. Uncertain matches are marked as ambiguous instead of being guessed. |
| **Cross-module links** | Follow calls across multi-DLL suites (including IAT `jmp` thunks), JNI `RegisterNatives`, .NET P/Invoke, Electron `.node` addons and Unity IL2CPP. |
| **Checked against objdump** | Calls, import calls, IAT thunks, tail calls and leaf functions match `objdump` on test binaries. |
| **Goes deeper when needed** | Optional Rizin and Ghidra analysis. Ghidra stays open, so repeat decompiles are quick. |
| **Claim ledger & reviewer** | A second pass compares the finished answer with the code using typed claims and a blind verifier. Objections that cannot point to a real code line are dropped. |
| **Local-only privacy lock** | Keep a project strictly on local models (`local_only`), route routine steps locally when possible, and audit every cloud request. |
| **You approve risky steps** | After the model has read data from a target, any tool that is not read-only needs your approval. |
| **Compatible tool auto-detect** | Settings detects and offers the exact JADX, Ghidra and Java versions accepted by the installed `rea-agents` package. |
| **Large projects** | Split a program into modules, give each one its own chat, or let Autopilot work through them. |
| **Clean Room & Rebuild Studio** | Blocks source and decompile tools, compiles verified observations into `SPEC.md` + `spec-ir.json`, runs your coding CLI in a sanitized environment, and tracks conformance vectors. |

## Quick start

**Requirements:** Windows 10/11 (x64) and one model source: LM Studio, a llama.cpp `llama-server.exe` with a GGUF model, an API, or one of the CLIs listed under [Models](#models). Building from source also needs Node.js 22.13+.

### Option A: Download the release

1. Download `Decompile-Studio-v2.0.5-win32-x64.zip` from the [latest release](https://github.com/ahmetselmancloud/decompile-studio/releases/latest) (you can verify the archive against `SHA256SUMS.txt`).
2. Extract the archive.
3. Run `Decompile Studio.exe`. The build is not code-signed, so Windows SmartScreen may warn you.

### Option B: Run from source

```bash
git clone https://github.com/ahmetselmancloud/decompile-studio.git
cd decompile-studio
npm install
npm run build:core   # needs Rust; builds native/rea-core
npm start
```

Run the test suite (374 automated JS tests + 32 Rust tests) and build a package:

```bash
cargo test --manifest-path native/rea-core/Cargo.toml
npm test
npm run package
```

### Try the example

[`examples/secret-note`](examples/secret-note) is the small DLL from the clip, with its source. Open `secret_note.dll` and ask how `reveal_note` works, then compare the answer with [`secret_note.c`](examples/secret-note/secret_note.c).

## Models

You choose the model. Size matters more than anything else here:

| Model size | What to expect |
|---|---|
| **14B or smaller** | Fine for finding functions and strings. Often misreads code, so the app shows a warning and does not let it act as the reviewer. |
| **About 30B** | The smallest size we suggest for explaining code. A 31B model solved the example above; a 7B model got the starting key wrong. |
| **70B or larger, or a large cloud model** | Our suggestion for long functions and questions that span several files. We have not measured this size yet. |

These are guidelines from a few small tests, not a benchmark. Local models keep code on your PC; cloud models usually answer better.

<details>
<summary><b>All supported model sources</b></summary>

| Category | Examples | Notes |
|---|---|---|
| Embedded Local GGUF | `llama-server` | Any GGUF model; found automatically in LM Studio, or pick the files yourself |
| Local OpenAI-Compatible Servers | LM Studio, Ollama, `llama.cpp`, vLLM | Point at any local OpenAI-style endpoint |
| Strata Local Server | Strata | Auto port and model discovery via `/api/serving`; never closes Strata |
| Cloud OpenAI-Compatible APIs | OpenAI, Anthropic, OpenCode Zen, OpenRouter, DeepSeek, Groq, Mistral, xAI, Google Gemini | Live **Fetch Models** picker (`/v1/models`), Bearer auth |
| Local Subscription Proxies | CLIProxyAPI, LiteLLM | Route subscription access through a local proxy |
| CLI & Subscription Engines | OpenCode CLI (2.0 or newer), Claude Code CLI, Gemini CLI, Codex CLI | Zero local VRAM overhead, live model dropdown |

</details>

## Supported targets

| Target | Details |
|---|---|
| Windows executables | `.exe` / `.dll` (C/C++/Go/Rust, PE32/PE32+) |
| Linux / Android native | ELF `.so` (`.eh_frame`, `.dynsym`, Itanium demangling, JNI `RegisterNatives` links) |
| .NET assemblies | Managed PE metadata (`MethodDef`, IL calls/strings, P/Invoke links, optional `ilspycmd`) |
| Electron apps | `app.asar` / JavaScript (`search_code`, bundle segmentation, source maps) |
| Running Windows processes | Attach to live processes |
| Android via ADB | Package browser, foreground capture, APK pull, manifest/string fallback via `apktool`, IL2CPP, React Native Hermes (HBC), Flutter AOT snapshots, DEX/JADX |

<details>
<summary><b>Keyboard shortcuts</b></summary>

| Shortcut | Action |
|---|---|
| `Ctrl+1` | Inspect |
| `Ctrl+2` | Investigation Plan |
| `Ctrl+3` | Code & Evidence Center |
| `Ctrl+4` | Rebuild Studio |
| `Ctrl+P` | Command Palette (search functions, symbols, addresses) |
| `X` | Open XREF Drawer (callers / callees / references) |
| `Tab` | Switch synchronized Pseudocode / Disassembly view |
| `N` / `F2` | Rename current function (stored in `project.db`) |
| `;` | Add or edit note on current address |
| `Alt+Left` / `Alt+Right` | Navigate Back / Forward in address history |
| `Ctrl+B` | Toggle Left Target Sidebar |
| `Ctrl+,` | Settings |
| `Esc` | Close active modal / popover |

</details>

## Security and privacy

- **Local by default:** projects are stored in local SQLite databases. There is no telemetry, and optional local crash reports (off by default) strip paths, symbols, secrets and target strings.
- **Cloud models see code:** if you pick a cloud model or CLI engine, your prompts and code excerpts go to that provider.
- **Your keys stay on your PC:** settings are never part of a release or of this repository.
- **Use it lawfully:** only analyze software you own or have permission to inspect.

## Built with

Electron 45, Node.js 22.13+, a Rust analysis core (`native/rea-core`), SQLite, and the [`rea-agents`](https://github.com/morluto/rea) MCP server. Check the quality yourself with `npm test` (359 tests), `cargo test --manifest-path native/rea-core/Cargo.toml` (32 tests) and `npm run eval` (60 questions with known answers, needs `objdump`).

The app is available in English and Turkish. It follows your Windows language until you pick one in Settings.

## License

[MIT](LICENSE). Bug reports and ideas are welcome in [Issues](https://github.com/ahmetselmancloud/decompile-studio/issues).
