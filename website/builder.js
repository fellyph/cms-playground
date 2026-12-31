import adapters from "./adapters.js";

export const DEFAULT_CLI_ARGS = { joomla: "user:list", typo3: "cache:flush", laravel: "route:list" };

export function defaultFetchPath(cms) {
  return cms === "laravel" ? "/up" : "/";
}

export const COMMAND_OUTPUT_DEFAULTS = Object.freeze({
  "build-snapshot": "./snapshot.zip",
  "publish-static": "./dist",
});

// The published CLI and the user's environment may have different defaults.
export function versionFlags(cms, cmsVersion, php) {
  const adapter = adapters[cms];
  return `--${cms}=${cmsVersion || adapter.defaultVersion} --php=${php || adapter.defaultPhp}`;
}

export function buildCommand({
  cms, command = "start", php, cmsVersion = "", port = "8790", fetchPath = defaultFetchPath(cms),
  cliArgs = "", outputPath, autoMount, useBlueprint, jsonOutput, debugVerbosity,
}) {
  const adapter = adapters[cms];
  if (!adapter.cliEntrypoint && command === "cli") command = "start";
  if (!adapter.supportedPhp.includes(php)) php = adapter.defaultPhp;

  const parts = ["npx @cms-playground/cli", command];
  if (command === "fetch") {
    parts.push(fetchPath.startsWith("/") ? fetchPath : `/${fetchPath}`);
  }
  parts.push(versionFlags(cms, cmsVersion, php));

  if (command === "start" && port && port !== "8790") parts.push(`--port=${port}`);
  const supportsSetup = command !== "cli" || cms === "laravel";
  if (supportsSetup && autoMount) parts.push("--auto-mount");
  if (command === "run-blueprint" || (supportsSetup && useBlueprint)) {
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
    parts.push("--", cliArgs.trim() || DEFAULT_CLI_ARGS[cms]);
  }

  const cliCommand = parts.join(" ");

  // Matching Agent Prompt
  let promptText = "";
  if (command === "start") {
    const report = adapter.adminPath ? "the URL and admin credentials" : "the URL and HTTP status";
    promptText = `Boot a disposable ${adapter.label} sandbox on PHP ${php} by running \`${cliCommand}\`. Wait until the server prints the Site URL, verify that the homepage returns HTTP 200 without PHP fatal errors, and report ${report}.`;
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
  return { command, php, cliCommand, promptText };
}
