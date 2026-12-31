import adapters from "./adapters.js";
import { buildCommand, COMMAND_OUTPUT_DEFAULTS, DEFAULT_CLI_ARGS, defaultFetchPath, versionFlags } from "./builder.js";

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

const CMS_PRESETS = Object.freeze({
  joomla: Object.freeze({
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
  laravel: Object.freeze({
    blueprintSteps: [{ step: "runArtisan", command: "migrate:status" }],
  }),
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
const argsByCms = new Map();
const fetchPathsByCms = new Map();
let previousCommand = "start";
let previousCms;

if (outputPathInput) {
  outputPathInput.addEventListener("input", () => {
    userEditedOutputPath = true;
  });
}

if (cliArgsInput) {
  cliArgsInput.addEventListener("input", () => {
    argsByCms.set(previousCms, cliArgsInput.value);
  });
}

function setBuilderNote(command, adapter) {
  if (!builderNote) return;

  if (command === "cli") {
    builderNote.textContent = `Run ${adapter.label} commands through ${adapter.cliEntrypoint}.`;
    return;
  }

  if (adapter === adapters.laravel && command === "start") {
    builderNote.textContent =
      "Laravel serves files from public/. Open / for the homepage or /up for the health check. Uncheck --auto-mount for a fresh app.";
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

  const fields = builderForm.elements;
  const cms = fields.cms.value;
  const adapter = adapters[cms];
  const nativeCli = document.getElementById("cmd-cli");
  nativeCli.disabled = !adapter.cliEntrypoint;
  nativeCli.closest("label").hidden = nativeCli.disabled;

  if (cms !== previousCms) {
    const selected = fields.php.value;
    fields.php.replaceChildren(...adapter.supportedPhp.map((version) => {
      const label = version === adapter.defaultPhp ? version + " (default)" : version;
      return new Option(label, version);
    }));
    fields.php.value = adapter.supportedPhp.includes(selected) ? selected : adapter.defaultPhp;
    fields.cmsVersion.value = adapter.defaultVersion;
    fields.cmsVersion.closest(".field").hidden = cms === "laravel";
    fields.laravelVersion.closest(".field").hidden = cms !== "laravel";
    if (previousCms) fetchPathsByCms.set(previousCms, fields.fetchPath.value);
    fields.fetchPath.value = fetchPathsByCms.get(cms) ?? defaultFetchPath(cms);
    cliArgsInput.value = argsByCms.get(cms) ?? DEFAULT_CLI_ARGS[cms] ?? "";
    previousCms = cms;
  }

  const selectedCommand = fields.command.value;
  if (selectedCommand !== previousCommand && !userEditedOutputPath && COMMAND_OUTPUT_DEFAULTS[selectedCommand]) {
    outputPathInput.value = COMMAND_OUTPUT_DEFAULTS[selectedCommand];
  }
  const cmsVersion = cms === "laravel" ? fields.laravelVersion.value : fields.cmsVersion.value.trim();
  const { command, php, cliCommand, promptText } = buildCommand({
    cms, cmsVersion, command: selectedCommand, php: fields.php.value,
    port: fields.port.value.trim(), fetchPath: fields.fetchPath.value.trim() || "/",
    cliArgs: cliArgsInput.value, outputPath: outputPathInput.value.trim(),
    autoMount: fields.autoMount.checked, useBlueprint: fields.useBlueprint.checked,
    jsonOutput: fields.json.checked, debugVerbosity: fields.quiet.checked,
  });
  fields.command.value = command;
  fields.php.value = php;
  previousCommand = command;

  // Toggle contextual fields and labels
  if (portField) portField.hidden = command !== "start";
  if (fetchPathField) fetchPathField.hidden = command !== "fetch";
  if (cliArgsField) cliArgsField.hidden = command !== "cli";
  if (outputPathField) {
    outputPathField.hidden = command !== "build-snapshot" && command !== "publish-static";
  }

  if (cliArgsLabel) {
    cliArgsLabel.textContent = `${adapter.label} CLI Arguments (after --)`;
  }
  if (outputPathLabel) {
    outputPathLabel.textContent =
      command === "publish-static" ? "Static Output Directory (--output)" : "Snapshot Output (--output)";
  }

  outCli.textContent = cliCommand;
  outPrompt.textContent = promptText;

  // Matching Starter Blueprint JSON
  const blueprint = {
    preferredVersions: {
      php,
      [cms]: cmsVersion || adapter.defaultVersion,
    },
    landingPage: adapter.adminPath ?? "/",
    steps: CMS_PRESETS[cms].blueprintSteps,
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

const drupalFlags = versionFlags("drupal");
const laravelFlags = versionFlags("laravel");
const AGENT_RULES = {
  agents: {
    filename: "AGENTS.md",
    content: `# Local CMS Verification with @cms-playground

Use \`@cms-playground\` to verify Joomla, WordPress, Drupal, TYPO3, Kirby, and Laravel projects in a local PHP-WASM sandbox (Node.js 24.18+, no local PHP or MySQL required).

## Standard Workflows
- **Start and auto-mount current project (JSON receipt on ephemeral port):**
  \`npx @cms-playground/cli start --joomla --auto-mount --port=0 --json\`
  (Replace \`--joomla\` with \`--wp\`, \`${drupalFlags}\`, \`--typo3\`, \`--kirby\`, or \`${laravelFlags}\`.)
- **Verify a route in one shot without leaving a server running:**
  \`npx @cms-playground/cli fetch / --wp --auto-mount --verify-status=200 --fail-on-php-error --json\`
- **Run a headless Blueprint (CI / smoke tests):**
  \`npx @cms-playground/cli run-blueprint ${drupalFlags} --blueprint=./blueprint.json --json\`
- **Export a portable snapshot or static build:**
  \`npx @cms-playground/cli build-snapshot --wp --blueprint=./blueprint.json --output=./snapshot.zip\`
  \`npx @cms-playground/cli publish-static --kirby --output=./dist --clean --fail-on-error\`
- **Run native CMS CLI without local PHP:**
  \`npx @cms-playground/cli cli --joomla -- user:list\`
  \`npx @cms-playground/cli cli --typo3 -- cache:flush\`
  \`npx @cms-playground/cli cli ${laravelFlags} -- route:list\`

## Agent Rules
1. Pass \`--json\` or set \`CMS_PLAYGROUND_AGENT=1\` for machine-readable \`{ data }\` / \`{ error }\` receipts.
2. Run \`npx @cms-playground/cli map --json\` or \`npx @cms-playground/cli docs adapter-steps\` for offline schemas.
3. Run \`npx @cms-playground/cli mcp\` (or \`npx @cms-playground/cli setup agent\`) to control Playgrounds over MCP.`,
  },
  claude: {
    filename: "CLAUDE.md",
    content: `# Claude Code — @cms-playground Guide

When testing Joomla, WordPress, Drupal, TYPO3, Kirby, or Laravel code in this repository, use \`npx @cms-playground/cli\` or the \`cms-playground\` MCP server instead of asking for Docker or local PHP.

## Setup
- Install the bundled skill and MCP server: \`npx @cms-playground/cli setup agent --agent claude-code --project --yes\`
- Generate the project AGENTS.md block: \`npx @cms-playground/cli agents init\`

## Commands
- Start with auto-mount: \`npx @cms-playground/cli start --joomla --auto-mount --port=0 --json\`
- One-shot HTTP check: \`npx @cms-playground/cli fetch / --wp --auto-mount --verify-status=200 --fail-on-php-error --json\`
- Headless Blueprint: \`npx @cms-playground/cli run-blueprint ${drupalFlags} --blueprint=./blueprint.json --json\`
- Static export: \`npx @cms-playground/cli publish-static --kirby --output=./dist --clean --fail-on-error\`
- Native CLI: \`npx @cms-playground/cli cli --typo3 -- cache:flush\`
- \`npx @cms-playground/cli cli ${laravelFlags} -- route:list\` to list Laravel routes with Artisan

## Verification Checklist
- Confirm \`--auto-mount\` detects your application, extension, plugin, module, or theme.
- Check \`fetch\` output or MCP \`fetch_page\` / \`read_php_logs\` for HTTP status and PHP errors.
- Stop any background \`start_playground\` instance when verification finishes.`,
  },
  cursor: {
    filename: "cms-playground.mdc",
    content: `---
description: Use @cms-playground to boot Joomla, WordPress, Drupal, TYPO3, Kirby, and Laravel PHP-WASM sandboxes locally
globs: ["**/*.php", "**/blueprint.json", "**/*.xml", "**/*.info.yml"]
alwaysApply: false
---

# @cms-playground Testing Rules

- Never assume local PHP, Apache, or MySQL is installed.
- Check available adapters and schemas offline with \`npx @cms-playground/cli map --json\`.
- Verify routes in one command with \`npx @cms-playground/cli fetch / --wp --auto-mount --verify-status=200 --fail-on-php-error --json\` (swap \`--wp\` for \`--joomla\`, \`${drupalFlags}\`, \`--typo3\`, \`--kirby\`, or \`${laravelFlags}\`).
- For non-interactive setup, run \`npx @cms-playground/cli run-blueprint\` with a \`blueprint.json\` validated against \`npx @cms-playground/cli docs adapter-steps\`.
- Pass \`--cwd=<dir>\` when running from outside the extension directory and \`--verbosity=debug\` when diagnosing boot failures.`,
  },
  skill: {
    filename: "SKILL.md",
    content: `---
name: cms-playground
description: Run Joomla, WordPress, Drupal, TYPO3, Kirby, and Laravel locally in WebAssembly (@php-wasm/node) with zero server or database setup.
---

# @cms-playground Skill

Install directly with \`npx @cms-playground/cli setup agent\` instead of copying by hand.

## Quick Commands
- \`npx @cms-playground/cli list --json\` to inspect supported adapters and PHP versions
- \`npx @cms-playground/cli start --joomla --auto-mount --port=0 --json\` to start a sandbox
- \`npx @cms-playground/cli fetch / ${drupalFlags} --auto-mount --verify-status=200 --fail-on-php-error --json\` for one-shot verification
- \`npx @cms-playground/cli run-blueprint --wp --blueprint=./blueprint.json --json\` for headless Blueprints
- \`npx @cms-playground/cli publish-static --kirby --output=./dist --clean --fail-on-error\` for static export
- \`npx @cms-playground/cli cli --typo3 -- cache:flush\` for native CMS CLI passthrough
- \`npx @cms-playground/cli cli ${laravelFlags} -- route:list\` to list Laravel routes with Artisan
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
