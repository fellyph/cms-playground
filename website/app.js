// Feature-detect native Popover API and load polyfill only when missing.
if (!Object.hasOwn(HTMLElement.prototype, "popover")) {
  import("https://unpkg.com/@oddbird/popover-polyfill@latest/dist/popover.min.js").catch(() => {});
}

/* ==========================================================================
   1. Responsive Single-<nav> Header & Floating Glass Scroll State
   ========================================================================== */

const header = document.getElementById("site-header");
const headerInner = header?.querySelector(".header-inner");
const siteMenu = document.getElementById("site-menu");

if (header && headerInner && siteMenu) {
  let lastHeaderWidth = 0;

  const updateNavLayout = () => {
    const isCurrentlyWide = header.classList.contains("is-wide");
    const currentWidth = header.clientWidth;

    if (!isCurrentlyWide && currentWidth <= lastHeaderWidth && lastHeaderWidth > 0) {
      return;
    }
    lastHeaderWidth = currentWidth;

    const wasPopoverOpen =
      siteMenu.hasAttribute("popover") &&
      (siteMenu.matches(":popover-open") || siteMenu.classList.contains(":popover-open"));

    header.classList.add("is-measuring");
    header.classList.add("is-wide");
    siteMenu.removeAttribute("popover");

    const fitsInline = headerInner.scrollWidth <= headerInner.clientWidth;

    if (!fitsInline) {
      header.classList.remove("is-wide");
      siteMenu.setAttribute("popover", "auto");
      if (wasPopoverOpen && typeof siteMenu.showPopover === "function") {
        try {
          siteMenu.showPopover();
        } catch {
          // Ignore if already open or unsupported
        }
      }
    }

    requestAnimationFrame(() => {
      header.classList.remove("is-measuring");
    });
  };

  const ro = new ResizeObserver(updateNavLayout);
  ro.observe(header);
  ro.observe(siteMenu);
  updateNavLayout();

  // Close mobile popover when clicking an in-page link
  siteMenu.addEventListener("click", (event) => {
    const link = event.target.closest("a");
    if (link && siteMenu.hasAttribute("popover") && typeof siteMenu.hidePopover === "function") {
      try {
        siteMenu.hidePopover();
      } catch {
        // Ignore
      }
    }
  });

  const updateScrollState = () => {
    header.classList.toggle("is-scrolled", window.scrollY > 24);
  };
  window.addEventListener("scroll", updateScrollState, { passive: true });
  updateScrollState();
}

/* ==========================================================================
   2. Clipboard Helper with Accessible Live-Region Feedback
   ========================================================================== */

const copyStatus = document.getElementById("copy-status");

async function copyText(text, button) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.setAttribute("readonly", "");
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand("copy");
      textarea.remove();
    }

    if (button) {
      const original = button.dataset.originalLabel || button.textContent.trim();
      button.dataset.originalLabel = original;
      button.textContent = "Copied!";
      clearTimeout(Number(button.dataset.resetTimer));
      const timer = setTimeout(() => {
        button.textContent = original;
      }, 1800);
      button.dataset.resetTimer = String(timer);
    }

    if (copyStatus) {
      copyStatus.textContent = "Copied to clipboard.";
      setTimeout(() => {
        copyStatus.textContent = "";
      }, 2000);
    }
  } catch {
    if (copyStatus) {
      copyStatus.textContent = "Copy failed. Please copy the text manually.";
    }
  }
}

document.addEventListener("click", (event) => {
  const btn = event.target.closest("[data-copy-text], [data-copy-target]");
  if (!btn) return;

  let text = btn.getAttribute("data-copy-text");
  if (!text) {
    const targetId = btn.getAttribute("data-copy-target");
    const targetEl = targetId ? document.getElementById(targetId) : null;
    text = targetEl ? targetEl.textContent.trim() : "";
  }

  if (text) {
    copyText(text, btn);
  }
});

/* ==========================================================================
   3. Hero Quick Command Toggle
   ========================================================================== */

const heroCmdText = document.getElementById("hero-cmd-text");
document.querySelectorAll("[data-hero-cmd]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const cmd = btn.getAttribute("data-hero-cmd");
    if (heroCmdText && cmd) {
      heroCmdText.textContent = cmd;
    }
    document.querySelectorAll("[data-hero-cmd]").forEach((el) => {
      const active = el === btn;
      el.classList.toggle("is-active", active);
      el.setAttribute("aria-pressed", String(active));
    });
  });
});

/* ==========================================================================
   4. Prompt CMS Filter
   ========================================================================== */

const promptCards = Array.from(document.querySelectorAll("#prompt-list .prompt-card"));
document.querySelectorAll("[data-prompt-filter]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const filter = btn.getAttribute("data-prompt-filter") || "all";
    document.querySelectorAll("[data-prompt-filter]").forEach((el) => {
      const active = el === btn;
      el.classList.toggle("is-active", active);
      el.setAttribute("aria-pressed", String(active));
    });

    promptCards.forEach((card) => {
      const cmsList = (card.getAttribute("data-cms") || "").split(/\s+/);
      card.hidden = filter !== "all" && !cmsList.includes(filter);
    });
  });
});

/* ==========================================================================
   5. Interactive CLI & Blueprint Builder
   ========================================================================== */

const CMS_ADAPTERS = Object.freeze({
  joomla: Object.freeze({
    flag: "--joomla",
    label: "Joomla",
    defaultVersion: "latest",
    defaultPhp: "8.4",
    supportedPhp: ["8.3", "8.4", "8.5"],
    landingPage: "/administrator/",
    cliEntrypoint: "cli/joomla.php",
    defaultCliArgs: "user:list",
    blueprintSteps: [
      {
        step: "setGlobalConfig",
        values: {
          sitename: "Agent Joomla Sandbox",
          debug: true,
        },
      },
      {
        step: "writeFile",
        path: "health.txt",
        data: "ok",
      },
      {
        step: "runSql",
        sql: "SELECT COUNT(*) FROM #__users;",
      },
    ],
  }),
  wp: Object.freeze({
    flag: "--wp",
    label: "WordPress",
    defaultVersion: "latest",
    defaultPhp: "8.4",
    supportedPhp: ["7.4", "8.0", "8.1", "8.2", "8.3", "8.4", "8.5"],
    landingPage: "/wp-admin/",
    cliEntrypoint: null,
    defaultCliArgs: "",
    blueprintSteps: [
      {
        step: "defineWpConfigConsts",
        consts: { WP_DEBUG: true },
      },
      {
        step: "setSiteOption",
        option: "blogname",
        value: "Agent WordPress Sandbox",
      },
      {
        step: "runPHP",
        code: "file_put_contents('health.txt', 'ok');",
      },
    ],
  }),
  drupal: Object.freeze({
    flag: "--drupal",
    label: "Drupal",
    defaultVersion: "latest",
    defaultPhp: "8.4",
    supportedPhp: ["8.3", "8.4", "8.5"],
    landingPage: "/user/login",
    cliEntrypoint: null,
    defaultCliArgs: "",
    blueprintSteps: [
      {
        step: "setSiteName",
        name: "Agent Drupal Sandbox",
      },
      {
        step: "setFrontPage",
        path: "/node",
      },
      {
        step: "runPHP",
        code: "file_put_contents('health.txt', 'ok');",
      },
    ],
  }),
  typo3: Object.freeze({
    flag: "--typo3",
    label: "TYPO3",
    defaultVersion: "13",
    defaultPhp: "8.4",
    supportedPhp: ["8.2", "8.3", "8.4"],
    landingPage: "/typo3",
    cliEntrypoint: "typo3/sysext/core/bin/typo3",
    defaultCliArgs: "cache:flush",
    blueprintSteps: [
      {
        step: "setSiteName",
        name: "Agent TYPO3 Sandbox",
      },
      {
        step: "runSql",
        sql: "SELECT COUNT(*) FROM be_users;",
      },
      {
        step: "runPHP",
        code: "file_put_contents('health.txt', 'ok');",
      },
    ],
  }),
  kirby: Object.freeze({
    flag: "--kirby",
    label: "Kirby",
    defaultVersion: "latest",
    defaultPhp: "8.4",
    supportedPhp: ["8.2", "8.3", "8.4", "8.5"],
    landingPage: "/panel",
    cliEntrypoint: null,
    defaultCliArgs: "",
    blueprintSteps: [
      {
        step: "setSiteTitle",
        title: "Agent Kirby Sandbox",
      },
      {
        step: "createPage",
        slug: "sandbox-check",
        title: "Sandbox Check",
        template: "default",
      },
      {
        step: "writeFile",
        path: "health.txt",
        data: "ok",
      },
    ],
  }),
});

const COMMAND_OUTPUT_DEFAULTS = Object.freeze({
  "build-snapshot": "./snapshot.zip",
  "publish-static": "./dist",
});

const builderForm = document.getElementById("builder-form");
const outCli = document.getElementById("out-cli");
const outPrompt = document.getElementById("out-prompt");
const outBlueprint = document.getElementById("out-blueprint");
const builderNote = document.getElementById("builder-note");
const portField = document.getElementById("port-field");
const fetchPathField = document.getElementById("fetch-path-field");
const cliArgsField = document.getElementById("cli-args-field");
const cliArgsLabel = document.getElementById("cli-args-label");
const cliArgsInput = document.getElementById("cli-args-input");
const outputPathField = document.getElementById("output-path-field");
const outputPathLabel = document.getElementById("output-path-label");
const outputPathInput = document.getElementById("output-path-input");

let userEditedOutputPath = false;
let userEditedCliArgs = false;
let previousCommand = "start";
let previousCms = "joomla";

if (outputPathInput) {
  outputPathInput.addEventListener("input", () => {
    userEditedOutputPath = true;
  });
}

if (cliArgsInput) {
  cliArgsInput.addEventListener("input", () => {
    userEditedCliArgs = true;
  });
}

function setBuilderNote(command, adapter) {
  if (!builderNote) return;

  if (command === "cli" && !adapter.cliEntrypoint) {
    builderNote.textContent = `Native cli passthrough supports Joomla (cli/joomla.php) and TYPO3 (typo3/sysext/core/bin/typo3). For ${adapter.label}, use run-blueprint with runPHP.`;
    return;
  }

  if (command === "fetch") {
    builderNote.textContent =
      "fetch boots an ephemeral instance, follows local redirects, checks HTTP status, and reports PHP errors.";
    return;
  }

  if (command === "publish-static") {
    builderNote.textContent =
      "publish-static crawls the booted CMS, rewrites URLs, and writes a .cms-playground-manifest.json file.";
    return;
  }

  if (command === "run-blueprint") {
    builderNote.textContent =
      "run-blueprint executes headlessly with no HTTP server, ideal for CI smoke tests and scripted agent verification.";
    return;
  }

  builderNote.textContent =
    "Tip: Use --port=0 in CI or multi-agent runs to let the OS assign a free port automatically.";
}

function generateBuilderOutput() {
  if (!builderForm || !outCli || !outPrompt || !outBlueprint) return;

  const data = new FormData(builderForm);
  const cms = String(data.get("cms") || "joomla");
  const adapter = CMS_ADAPTERS[cms] || CMS_ADAPTERS.joomla;
  const command = String(data.get("command") || "start");
  const php = String(data.get("php") || adapter.defaultPhp);
  const cmsVersion = String(data.get("cmsVersion") || "").trim();
  const port = String(data.get("port") || "8790").trim();
  const fetchPath = String(data.get("fetchPath") || "/").trim() || "/";

  // Keep default output path and CLI args synchronized unless the user edited them manually.
  if (command !== previousCommand && !userEditedOutputPath && outputPathInput && COMMAND_OUTPUT_DEFAULTS[command]) {
    outputPathInput.value = COMMAND_OUTPUT_DEFAULTS[command];
  }
  if (cms !== previousCms && !userEditedCliArgs && cliArgsInput && adapter.defaultCliArgs) {
    cliArgsInput.value = adapter.defaultCliArgs;
  }
  previousCommand = command;
  previousCms = cms;

  const cliArgs = String(cliArgsInput?.value || adapter.defaultCliArgs || "user:list").trim();
  const outputPath = String(
    outputPathInput?.value || COMMAND_OUTPUT_DEFAULTS[command] || "./snapshot.zip"
  ).trim();
  const autoMount = builderForm.elements.autoMount?.checked ?? false;
  const useBlueprint = builderForm.elements.useBlueprint?.checked ?? false;
  const jsonOutput = builderForm.elements.json?.checked ?? false;
  const debugVerbosity = builderForm.elements.quiet?.checked ?? false;

  // Toggle contextual fields and labels
  if (portField) portField.hidden = command !== "start";
  if (fetchPathField) fetchPathField.hidden = command !== "fetch";
  if (cliArgsField) cliArgsField.hidden = command !== "cli";
  if (outputPathField) {
    outputPathField.hidden = command !== "build-snapshot" && command !== "publish-static";
  }

  if (cliArgsLabel) {
    cliArgsLabel.textContent = adapter.cliEntrypoint
      ? `${adapter.label} CLI Arguments (after --)`
      : `Native CLI Arguments (Joomla / TYPO3)`;
  }
  if (outputPathLabel) {
    outputPathLabel.textContent =
      command === "publish-static" ? "Static Output Directory (--output)" : "Snapshot Output (--output)";
  }

  const cmsWithVersion =
    cmsVersion && cmsVersion.toLowerCase() !== adapter.defaultVersion.toLowerCase() && cmsVersion.toLowerCase() !== "latest"
      ? `${adapter.flag}=${cmsVersion}`
      : adapter.flag;

  const parts = ["npx @cms-playground/cli", command];
  if (command === "fetch") {
    parts.push(fetchPath.startsWith("/") ? fetchPath : `/${fetchPath}`);
  }
  parts.push(cmsWithVersion);

  if (php && php !== adapter.defaultPhp) parts.push(`--php=${php}`);
  if (command === "start" && port && port !== "8790") parts.push(`--port=${port}`);
  if (command !== "cli" && autoMount) parts.push("--auto-mount");
  if (command === "run-blueprint" || (command !== "cli" && useBlueprint)) {
    parts.push("--blueprint=./blueprint.json");
  }
  if (command === "build-snapshot" || command === "publish-static") {
    parts.push(`--output=${outputPath || COMMAND_OUTPUT_DEFAULTS[command]}`);
  }
  if (command === "fetch") {
    parts.push("--verify-status=200", "--fail-on-php-error");
  }
  if (jsonOutput) parts.push("--json");
  if (debugVerbosity) parts.push("--verbosity=debug");
  if (command === "cli") {
    parts.push("--", cliArgs || adapter.defaultCliArgs || "user:list");
  }

  const cliCommand = parts.join(" ");
  outCli.textContent = cliCommand;

  // Matching Agent Prompt
  let promptText = "";
  if (command === "start") {
    promptText = `Boot a disposable ${adapter.label} sandbox on PHP ${php} by running \`${cliCommand}\`. Wait until the server prints the Site URL, verify that the homepage returns HTTP 200 without PHP fatal errors, and report the URL and admin credentials.`;
  } else if (command === "fetch") {
    promptText = `Run \`${cliCommand}\` to verify \`${fetchPath}\` on ${adapter.label} (PHP ${php}). Confirm HTTP 200 and zero PHP errors.`;
  } else if (command === "run-blueprint") {
    promptText = `Create or update \`./blueprint.json\` for ${adapter.label} (PHP ${php}), then execute it headlessly with \`${cliCommand}\`. Confirm every Blueprint step completes with exit code 0 and summarize the output.`;
  } else if (command === "build-snapshot") {
    promptText = `Run \`${cliCommand}\` to package a configured ${adapter.label} site into \`${outputPath || "./snapshot.zip"}\`. Confirm the zip archive exists and report its file size.`;
  } else if (command === "publish-static") {
    promptText = `Run \`${cliCommand}\` to crawl and export a static build of ${adapter.label} into \`${outputPath || "./dist"}\`. Verify zero crawl errors and check \`.cms-playground-manifest.json\`.`;
  } else {
    promptText = `Run the native ${adapter.label} CLI command inside PHP-WASM via \`${cliCommand}\` (no local PHP required) and summarize the command output.`;
  }
  outPrompt.textContent = promptText;

  // Matching Starter Blueprint JSON
  const blueprint = {
    preferredVersions: {
      php,
      [cms]: cmsVersion || adapter.defaultVersion,
    },
    landingPage: adapter.landingPage,
    steps: adapter.blueprintSteps,
  };

  outBlueprint.textContent = JSON.stringify(blueprint, null, 2);
  setBuilderNote(command, adapter);
}

if (builderForm) {
  builderForm.addEventListener("input", generateBuilderOutput);
  builderForm.addEventListener("change", generateBuilderOutput);
  generateBuilderOutput();
}

// Accessible Output Tabs (CLI Command / Agent Prompt / Blueprint JSON)
const outputTabs = Array.from(document.querySelectorAll("[data-output-tab]"));

function selectOutputTab(targetTab, { moveFocus = false } = {}) {
  if (!targetTab) return;

  outputTabs.forEach((el) => {
    const isActive = el === targetTab;
    el.classList.toggle("is-active", isActive);
    el.setAttribute("aria-selected", String(isActive));
    el.tabIndex = isActive ? 0 : -1;
    const panelId = el.getAttribute("aria-controls");
    const panel = panelId ? document.getElementById(panelId) : null;
    if (panel) panel.hidden = !isActive;
  });

  if (moveFocus) {
    targetTab.focus();
  }

  generateBuilderOutput();
}

outputTabs.forEach((tab, index) => {
  tab.addEventListener("click", () => {
    selectOutputTab(tab);
  });

  tab.addEventListener("keydown", (event) => {
    let nextIndex = null;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % outputTabs.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + outputTabs.length) % outputTabs.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = outputTabs.length - 1;
    }

    if (nextIndex !== null) {
      event.preventDefault();
      selectOutputTab(outputTabs[nextIndex], { moveFocus: true });
    }
  });
});

/* ==========================================================================
   6. Drop-in Agent Instructions (AGENTS.md / CLAUDE.md / Cursor / SKILL.md)
   ========================================================================== */

const AGENT_RULES = {
  agents: {
    filename: "AGENTS.md",
    content: `# Local CMS Verification with @cms-playground

Use \`@cms-playground\` to verify Joomla, WordPress, Drupal, TYPO3, and Kirby projects in a local PHP-WASM sandbox (Node.js 24.18+, no local PHP or MySQL required).

## Standard Workflows
- **Start and auto-mount current project (JSON receipt on ephemeral port):**
  \`npx @cms-playground/cli start --joomla --auto-mount --port=0 --json\`
  (Replace \`--joomla\` with \`--wp\`, \`--drupal\`, \`--typo3\`, or \`--kirby\`.)
- **Verify a route in one shot without leaving a server running:**
  \`npx @cms-playground/cli fetch / --wp --auto-mount --verify-status=200 --fail-on-php-error --json\`
- **Run a headless Blueprint (CI / smoke tests):**
  \`npx @cms-playground/cli run-blueprint --drupal --blueprint=./blueprint.json --json\`
- **Export a portable snapshot or static build:**
  \`npx @cms-playground/cli build-snapshot --wp --blueprint=./blueprint.json --output=./snapshot.zip\`
  \`npx @cms-playground/cli publish-static --kirby --output=./dist --clean --fail-on-error\`
- **Run native CMS CLI without local PHP:**
  \`npx @cms-playground/cli cli --joomla -- user:list\`
  \`npx @cms-playground/cli cli --typo3 -- cache:flush\`

## Agent Rules
1. Pass \`--json\` or set \`CMS_PLAYGROUND_AGENT=1\` for machine-readable \`{ data }\` / \`{ error }\` receipts.
2. Run \`npx @cms-playground/cli map --json\` or \`npx @cms-playground/cli docs adapter-steps\` for offline schemas.
3. Run \`npx @cms-playground/cli mcp\` (or \`npx @cms-playground/cli setup agent\`) to control Playgrounds over MCP.`,
  },
  claude: {
    filename: "CLAUDE.md",
    content: `# Claude Code — @cms-playground Guide

When testing Joomla, WordPress, Drupal, TYPO3, or Kirby code in this repository, use \`npx @cms-playground/cli\` or the \`cms-playground\` MCP server instead of asking for Docker or local PHP.

## Setup
- Install the bundled skill and MCP server: \`npx @cms-playground/cli setup agent --agent claude-code --project --yes\`
- Generate the project AGENTS.md block: \`npx @cms-playground/cli agents init\`

## Commands
- Start with auto-mount: \`npx @cms-playground/cli start --joomla --auto-mount --port=0 --json\`
- One-shot HTTP check: \`npx @cms-playground/cli fetch / --wp --auto-mount --verify-status=200 --fail-on-php-error --json\`
- Headless Blueprint: \`npx @cms-playground/cli run-blueprint --drupal --blueprint=./blueprint.json --json\`
- Static export: \`npx @cms-playground/cli publish-static --kirby --output=./dist --clean --fail-on-error\`
- Native CLI: \`npx @cms-playground/cli cli --typo3 -- cache:flush\`

## Verification Checklist
- Confirm \`--auto-mount\` detects your extension, plugin, module, or theme.
- Check \`fetch\` output or MCP \`fetch_page\` / \`read_php_logs\` for HTTP status and PHP errors.
- Stop any background \`start_playground\` instance when verification finishes.`,
  },
  cursor: {
    filename: "cms-playground.mdc",
    content: `---
description: Use @cms-playground to boot Joomla, WordPress, Drupal, TYPO3, and Kirby PHP-WASM sandboxes locally
globs: ["**/*.php", "**/blueprint.json", "**/*.xml", "**/*.info.yml"]
alwaysApply: false
---

# @cms-playground Testing Rules

- Never assume local PHP, Apache, or MySQL is installed.
- Check available adapters and schemas offline with \`npx @cms-playground/cli map --json\`.
- Verify routes in one command with \`npx @cms-playground/cli fetch / --wp --auto-mount --verify-status=200 --fail-on-php-error --json\` (swap \`--wp\` for \`--joomla\`, \`--drupal\`, \`--typo3\`, or \`--kirby\`).
- For non-interactive setup, run \`npx @cms-playground/cli run-blueprint\` with a \`blueprint.json\` validated against \`npx @cms-playground/cli docs adapter-steps\`.
- Pass \`--cwd=<dir>\` when running from outside the extension directory and \`--verbosity=debug\` when diagnosing boot failures.`,
  },
  skill: {
    filename: "SKILL.md",
    content: `---
name: cms-playground
description: Run Joomla, WordPress, Drupal, TYPO3, and Kirby locally in WebAssembly (@php-wasm/node) with zero server or database setup.
---

# @cms-playground Skill

Install directly with \`npx @cms-playground/cli setup agent\` instead of copying by hand.

## Quick Commands
- \`npx @cms-playground/cli list --json\` to inspect all five CMS adapters and PHP versions
- \`npx @cms-playground/cli start --joomla --auto-mount --port=0 --json\` to start a sandbox
- \`npx @cms-playground/cli fetch / --drupal --auto-mount --verify-status=200 --fail-on-php-error --json\` for one-shot verification
- \`npx @cms-playground/cli run-blueprint --wp --blueprint=./blueprint.json --json\` for headless Blueprints
- \`npx @cms-playground/cli publish-static --kirby --output=./dist --clean --fail-on-error\` for static export
- \`npx @cms-playground/cli cli --typo3 -- cache:flush\` for native CMS CLI passthrough
- \`npx @cms-playground/cli mcp\` to expose Playgrounds over stdio MCP

## Guardrails
1. Pass \`--json\` (or \`CMS_PLAYGROUND_AGENT=1\`) for structured receipts and exit codes.
2. Run \`npx @cms-playground/cli docs adapter-steps\` before authoring CMS-specific Blueprint steps.
3. Use \`--reset\` with \`--site=<dir>\` to re-initialize persistent sites cleanly.`,
  },
};

const ruleFilenameEl = document.getElementById("rule-filename");
const ruleContentEl = document.getElementById("rule-content");
const downloadRuleBtn = document.getElementById("download-rule-btn");
let activeRuleKey = "agents";

function renderRule(key) {
  const entry = AGENT_RULES[key] || AGENT_RULES.agents;
  activeRuleKey = key;
  if (ruleFilenameEl) ruleFilenameEl.textContent = entry.filename;
  if (ruleContentEl) ruleContentEl.textContent = entry.content;
}

document.querySelectorAll("[data-rule-target]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const key = btn.getAttribute("data-rule-target") || "agents";
    document.querySelectorAll("[data-rule-target]").forEach((el) => {
      const active = el === btn;
      el.classList.toggle("is-active", active);
      el.setAttribute("aria-pressed", String(active));
    });
    renderRule(key);
  });
});

if (downloadRuleBtn) {
  downloadRuleBtn.addEventListener("click", () => {
    const entry = AGENT_RULES[activeRuleKey] || AGENT_RULES.agents;
    const blob = new Blob([entry.content + "\n"], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = entry.filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
}

renderRule("agents");
