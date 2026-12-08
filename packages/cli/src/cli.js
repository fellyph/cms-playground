// Public library entrypoint for @cms-playground/cli.
// Registers all built-in CMS adapters and re-exports CLI commands and helpers.

import { ensureAllBuiltinAdapters } from './runner.js';
export {
  HELP_TEXT,
  ensureAllBuiltinAdapters,
  ensureBuiltinAdapter,
  isAgentMode,
  parseCliArgs,
  run,
  wantsJsonOutput,
} from './runner.js';
export { initAgentsFile } from './agents-init.js';
export { formatDoctorText, probeTcpPort, runDoctorChecks } from './doctor.js';
export { formatDocsText, loadDocsCatalog, queryDocs } from './docs.js';
export { extractPhpErrors, fetchPlaygroundPage, summarizeHtmlBody } from './fetch.js';
export {
  buildCliMap,
  buildCliPaths,
  findCommandHelp,
  renderCommandHelp,
  renderGlobalHelp,
} from './map.js';
export { MCP_TOOLS, createMcpServer, runMcpServer } from './mcp.js';
export { openInBrowser, resolveOpenCommand } from './open-browser.js';
export {
  PROJECT_CONFIG_FILENAME,
  findProjectConfigPath,
  loadProjectConfig,
  validateProjectConfig,
} from './project-config.js';
export {
  CMS_BRANDS,
  formatError,
  getCmsBrand,
  renderCmsLogo,
  renderStartBanner,
} from './ui.js';

await ensureAllBuiltinAdapters();
