# Performance & Agent-Workflow Benchmark: `@cms-playground/cli` vs `@wp-playground/cli`

## Test Environment

- **Date:** 2026-12-08
- **Hardware:** Apple M4 Pro (12 cores), 24 GB RAM, macOS (`darwin 27.2.0`)
- **Runtime:** Node.js `v22.16.0`
- **Pinned Targets:** PHP `8.4`, WordPress `latest`
  - `@cms-playground/cli` `v0.4.0` (`@php-wasm/node` `3.1.62`)
  - `@wp-playground/cli` `v3.1.68` (`@php-wasm/node` `3.1.68`) — tested with both `--workers=1` and default workers (`min(6, cpus-1)` = 6 workers)
- **Harness:** [`scripts/benchmark-wp-playground.mjs`](../../scripts/benchmark-wp-playground.mjs)
- **Raw Data:** [`docs/benchmarks/results-latest.json`](./results-latest.json)

Re-run at any time:

```bash
node scripts/benchmark-wp-playground.mjs --php=8.4 --wp=latest
```

---

## 1. Runtime & CLI Benchmark Results

### Startup, Shutdown & Memory Footprint

| Metric | `@cms-playground/cli` | `@wp-playground/cli` (`--workers=1`) | `@wp-playground/cli` (default: 6 workers) | Delta (`cms` vs `wp w=1`) |
|---|---:|---:|---:|---:|
| **Cold Boot** (empty cache -> `200 OK`) | **5,882 ms** | 7,380 ms | — | **1.25× faster** |
| **Warm Boot** (p50, 3 runs) | **507 ms** | 6,124 ms | 6,397 ms | **12.1× faster** |
| **Graceful Stop** (p50 `SIGTERM`) | **9 ms** | 176 ms | 190 ms | **19.6× faster** |
| **Peak RSS (Warm Boot)** | **393 MB** | 801 MB | 1,731 MB | **2.0× less RAM** (4.4× vs default) |
| **Headless `run-blueprint`** (p50, 3 runs) | **475 ms** (352 MB) | 7,208 ms (1,580 MB) | — | **15.2× faster** (4.5× less RAM) |

### Sequential HTTP Latency (20 requests/route after 3 warmup requests)

| Route | `@cms-playground/cli` p50 (mean) | `@wp-playground/cli` (`w=1`) p50 (mean) | `@wp-playground/cli` (default) p50 (mean) | Speedup (`cms` vs `wp w=1`) |
|---|---:|---:|---:|---:|
| `/` (Homepage HTML, ~69 KB) | **212.7 ms** (213.6 ms) | 419.9 ms (420.3 ms) | 430.1 ms (442.5 ms) | **1.97× faster** |
| `/wp-login.php` (Login, 5.7 KB) | **148.7 ms** (149.8 ms) | 346.5 ms (347.3 ms) | 364.4 ms (366.6 ms) | **2.33× faster** |
| `/?rest_route=/wp/v2/posts` (REST JSON, ~2 KB) | **160.1 ms** (168.5 ms) | 343.8 ms (352.0 ms) | 358.4 ms (364.7 ms) | **2.15× faster** |
| `/wp-json/wp/v2/posts` (Pretty REST) | 351.1 ms ⚠️ *(returned 69 KB HTML!)* | **356.4 ms** (1,901 B JSON) | **367.0 ms** (1,901 B JSON) | Bug in `cms-playground` (see below) |
| `/wp-includes/js/jquery/jquery.min.js` (Static, 87 KB) | **0.5 ms** (0.5 ms) | 0.8 ms (0.9 ms) | 1.1 ms (2.1 ms) | **1.6× faster** |

> **Diagnostic note (`--intl=false`):** Testing `@wp-playground/cli --workers=1 --intl=false` produced `6,390 ms` boot and `416.1 ms` p50 on `/`, confirming that the 2× per-request gap is architectural (worker IPC + VFS file reads), not the `intl` extension.

### Concurrent HTTP Load (32 requests to `/`)

| Concurrency | `@cms-playground/cli` | `@wp-playground/cli` (`w=1`) | `@wp-playground/cli` (default: 6 workers) |
|---|---:|---:|---:|
| **`c=1`** | **4.64 req/s** (p50 198 ms) | 2.41 req/s (p50 396 ms) | 2.30 req/s (p50 419 ms) |
| **`c=4`** | **5.00 req/s** (p50 952 ms, p95 1,023 ms) | 2.04 req/s (p50 1,595 ms) | 4.72 req/s (p50 716 ms, p95 1,472 ms) |
| **`c=8`** | 5.03 req/s (p50 991 ms, p95 3,732 ms) | 2.40 req/s (p50 3,304 ms) | **8.56 req/s** (p50 505 ms, p95 1,805 ms) |
| **Peak RSS under load** | **430 MB** | 790 MB | 1,821 MB |

---

## 2. Agent-Workflow Benchmark Results

### A1. Tool / CLI Discovery

| Approach | Time | Output Size | Est. Tokens | Machine-Parseable |
|---|---:|---:|---:|---|
| `cms-playground map --json` | **46.8 ms** | 25,522 B | 6,381 | Yes (JSON) |
| `wp-playground --help` + `server --help` | 288.3 ms | **6,929 B** | **1,733** | No (human text) |

### A2. 3-Edit WordPress Plugin Verification Loop

An agent edits a mounted WordPress plugin 3 times and verifies `/` after each edit:

| Agent Pattern | Boot | Per-Edit Verify (p50) | Total 3-Edit Loop | Response Bytes | Est. Context Tokens |
|---|---:|---:|---:|---:|---:|
| **`@cms-playground/cli` MCP stateful** (`start_playground` + 3× `fetch_page` `summary`) | **395 ms** | **214 ms** | **1,121 ms** | 2,793 B | **699 tokens** |
| **`@cms-playground/cli` stateless CLI** (3× `fetch / --summary --json`) | — | 654 ms | **1,976 ms** | **1,380 B** | **345 tokens** |
| **`@wp-playground/cli` stateful server** (1× boot + 3× raw HTML fetch) | 6,650 ms | 411 ms | 8,074 ms | 209,388 B | 52,347 tokens |
| **`@wp-playground/cli` stateless per-edit** (3× boot + raw HTML fetch) | — | 7,622 ms | 22,934 ms | 209,388 B | 52,347 tokens |

**Takeaway:** A stateful MCP loop with compact summaries is **7.2× faster than stateful `@wp-playground/cli`**, **20.5× faster than stateless `@wp-playground/cli`**, and uses **75× fewer LLM context tokens** (`699` vs `52,347`).

---

## 3. Opportunities for Improvement in `@cms-playground/cli`

1. **Add opt-in `--workers=<n>` worker pool (default `1`)**
   - *Evidence:* `@cms-playground/cli` is 2× faster per worker (`4.64` vs `2.41 req/s`), but flatlines at **5.0 req/s** under `c=4`/`c=8` with p95 latency jumping to **3.73s** because `createRequestQueue()` in `packages/core/src/runtime.js` serializes all PHP requests onto a single WASM instance.
   - *Recommendation:* Keep default `workers=1` (preserving 500 ms boot & 393 MB RAM), and add `--workers=<n|auto>` for concurrent workloads (browser assets, parallel E2E tests). At ~4.6 req/s per worker, 4 workers should hit **15–18+ req/s**.

2. **Fix WordPress pretty permalinks & `/wp-json/*` routing**
   - *Evidence:* `/wp-json/wp/v2/posts` returned `69,310 B` (the HTML homepage) in `351 ms`, whereas `/?rest_route=/wp/v2/posts` returned the actual `2,015 B` JSON in `160 ms`.
   - *Recommendation:* During prepared-site setup in `packages/wordpress/src/index.js`, set a non-plain `permalink_structure` (e.g., `/%postname%/`) and flush rewrite rules so `/wp-json/` and pretty permalinks work out of the box just like `@wp-playground/cli`.

3. **Support `setSiteOptions` (plural) in WordPress Blueprints**
   - *Evidence:* Official WordPress Playground Blueprints use `{ step: "setSiteOptions", options: { ... } }`, while `@cms-playground/wordpress` only implements `{ step: "setSiteOption", option, value }`.
   - *Recommendation:* Add `setSiteOptions` to `packages/wordpress/src/index.js` while keeping `setSiteOption` as a backwards-compatible alias so official WP Playground Blueprints run unmodified.

4. **Add CMS-scoped filtering to `cms-playground map --json`**
   - *Evidence:* `cms-playground map --json` is 6× faster than `--help` (46.8 ms) and machine-parseable, but outputs **25.5 KB (~6,381 tokens)** because it includes all 5 CMS adapters and every flag.
   - *Recommendation:* Support `cms-playground map --wp --json` (or `--compact`) to cut agent discovery cost to ~1,200–1,500 tokens.

5. **Upgrade `@php-wasm/node` from `3.1.62` to `3.1.68+`**
   - Keeps `@cms-playground/core` aligned with upstream PHP-WASM, SQLite, and Node runtime fixes.

---

## 4. Performance & Agent-UX Suggestions for `@wp-playground/cli`

1. **Add a Persistent Prepared-Site Cache + Copy-on-Write OverlayFS** *(~12× warm boot & ~15× `run-blueprint` speedup)*
   - *Evidence:* Warm boot takes **6.12s** (`workers=1`) and `run-blueprint` takes **7.21s** vs **507 ms** / **475 ms** in `@cms-playground/cli`.
   - *Why:* Every ephemeral run re-extracts WordPress ZIPs and re-runs WP/SQLite initialization.
   - *Suggestion:* Cache a pre-installed WP+SQLite directory keyed by `(wpVersion, phpVersion, sqlitePluginVersion)` and mount ephemeral sessions through a CoW overlay (cloning only modified files + SQLite DB on write).

2. **Lazy / On-Demand Worker Spawning + Single-Worker Default for `run-blueprint`** *(50–60% RAM reduction)*
   - *Evidence:* Default `--workers` eagerly spawns 6 PHP-WASM workers on a 12-core machine, consuming **1.73–1.82 GB RSS** even when idle. Surprisingly, `run-blueprint` also peaked at **1.58 GB RSS**.
   - *Suggestion:* Boot 1 primary worker immediately so the server becomes ready faster at ~800 MB, and spawn extra workers lazily only when concurrent requests queue up. Ensure `run-blueprint` never allocates a multi-worker pool.

3. **Hot-File In-Memory Pack + V8 Bytecode Compile Cache** *(up to ~2× lower single-request TTFB)*
   - *Evidence:* Single-request PHP latency is ~2× slower than `@cms-playground/cli` on identical PHP 8.4 + WP `latest` (`420 ms` vs `213 ms` on `/`; `347 ms` vs `149 ms` on `/wp-login.php`), even with `--intl=false` (`416 ms`).
   - *Suggestion:* Enable `module.enableCompileCache()` for the large `@php-wasm` JS bundle, pack/preload hot read-only WordPress core PHP files into memory to avoid per-`require_once` VFS/host bridge overhead, and consider an in-process fast path when `--workers=1`.

4. **First-Class Agent Primitives (`fetch --summary --json`, `--ready-file`, MCP)** *(~75× token reduction)*
   - *Evidence:* Agents using `@wp-playground/cli` today must spawn a server, poll stdout/port, fetch raw ~70 KB HTML (52k tokens over 3 edits), and manually tear down the process.
   - *Suggestion:* Add a one-shot `wp-playground fetch <path> --summary --json` (returning HTTP status, title, bounded text excerpt, and extracted PHP errors), a `--ready-file` JSON receipt for `server`, and an optional stdio MCP server so agents can reuse a warm instance across edits.

---

## 5. How to Achieve Best Results Working with AI Agents

Based on the measured numbers in Suite 5, follow these five practices when pairing coding agents with WordPress Playground CLIs:

1. **Reuse a stateful session across edit-verify cycles**
   - Keep one Playground instance alive via **MCP** (`start_playground` -> repeated `fetch_page`) or a single background server with `--auto-mount` instead of rebooting on every edit.
   - *Measured impact:* Drops per-edit verification from **654 ms -> 214 ms** (3× faster) on `@cms-playground/cli`, and from **7.62s -> 411 ms** (18.5× faster) on `@wp-playground/cli`.

2. **Return structured summaries + PHP errors, not raw HTML**
   - Use `fetch_page` with `format: "summary"` (MCP) or `cms-playground fetch / --summary --json` (CLI).
   - *Measured impact:* Reduces context usage from **52,347 tokens -> 345–699 tokens** (**75–150× fewer tokens**) while still verifying HTTP status, page title/excerpt, and zero PHP warnings/fatals. Only request `format: "full"` when inspecting specific markup.

3. **When using `@wp-playground/cli` with agents today, tune flags for sequential agent loops**
   - Pass `--workers=1` (saves **~1 GB RAM** and **~300 ms** boot time since agents test sequentially).
   - Keep one server alive across edits and filter `curl` responses in the shell (extracting HTTP status, `<title>`, expected markers, and `Fatal error|Warning|Notice` lines) instead of piping raw 70 KB HTML into the LLM context.

4. **Use machine-readable readiness & dry-run validation**
   - Prefer `--ready-file=<path> --json` over stdout regex scraping to avoid startup race conditions.
   - Validate Blueprints with `--dry-run` before booting PHP-WASM to catch schema errors (like `setSiteOption` vs `setSiteOptions`) in <50 ms.

5. **Scope tool discovery to the target CMS**
   - Avoid loading full multi-CMS catalogs into context on every turn; cache or scope discovery output to the active CMS (`wp`) and rely on concise MCP tool schemas.
