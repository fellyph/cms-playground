import { EXIT_CODES, PlaygroundError } from '../errors.js';
import { DOCUMENT_ROOT } from '../runtime.js';

export function normalizePublishOptions(input = {}) {
  const options = typeof input === 'string' ? { outputDir: input } : input;
  return {
    target: options.target ?? 'local',
    baseUrl: options.baseUrl ?? null,
    seeds: options.seeds ?? [],
    exclude: options.exclude ?? [],
    maxPages: options.maxPages ?? 500,
    outputDir: options.outputDir ?? './dist',
    clean: Boolean(options.clean),
    writeManifest: options.writeManifest !== false,
    space: options.space ?? null,
    team: options.team ?? null,
    access: options.access ?? null,
    branch: options.branch ?? null,
    message: options.message ?? null,
    dryRun: Boolean(options.dryRun),
    token: options.token ?? null,
    apiUrl: options.apiUrl ?? null,
    profile: options.profile ?? null,
    claimToken: options.claimToken ?? null,
    execFile: options.execFile ?? null,
  };
}

export async function resolvePublisherOrThrow(name) {
  const { getPublisher, listPublishers } = await import('./index.js');
  const publisher = getPublisher(name);
  if (!publisher) {
    const available = listPublishers().map((p) => p.name).join(', ') || '(none)';
    throw new PlaygroundError(`Unknown publish target "${name}". Available targets: ${available}`, {
      code: 'invalid_option',
      exitCode: EXIT_CODES.VALIDATION,
      suggestions: [`Specify one of: ${available}`],
    });
  }
  return publisher;
}

export async function publishSite({ booted, adapter, dispatch, siteUrl, publisher, config }) {
  const { exportStaticSite } = await import('./index.js');
  const { target, baseUrl, seeds, exclude, maxPages, ...options } = config;
  publisher ??= await resolvePublisherOrThrow(target);
  const { php, statusLog: log } = booted;
  const { files, manifest } = await exportStaticSite({
    dispatch,
    adapter,
    version: booted.bundle?.version ?? booted.effectiveVersion,
    phpVersion: booted.effectivePhp,
    siteUrl,
    baseUrl,
    seeds,
    exclude,
    maxPages,
    php,
    documentRoot: DOCUMENT_ROOT,
    log,
  });
  const published = await publisher.publish({ files, manifest, options, log });
  const { stats } = manifest;
  return {
    target: published.target,
    outputDir: published.outputDir ?? null,
    url: published.url ?? null,
    ...(published.versionUrl !== undefined ? { versionUrl: published.versionUrl } : {}),
    ...(published.versionId !== undefined ? { versionId: published.versionId } : {}),
    ...(published.spaceId !== undefined ? { spaceId: published.spaceId } : {}),
    ...(published.dryRun !== undefined ? { dryRun: published.dryRun } : {}),
    filesWritten: published.filesWritten,
    filesDeleted: published.filesDeleted ?? 0,
    bytes: published.bytes,
    pages: stats.pages,
    assets: stats.assets,
    durationMs: stats.durationMs,
    warnings: stats.warnings,
    errors: stats.errors,
    diff: published.diff ?? null,
    manifest,
  };
}
