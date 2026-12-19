// Static site export orchestrator: crawl -> rewrite URLs -> build content-addressed manifest.

import { crawlSite } from './crawler.js';
import { buildManifest } from './manifest.js';
import {
  isCssContentType,
  isHtmlContentType,
  isXmlContentType,
  normalizeBaseUrl,
  rewriteCss,
  rewriteHtml,
  rewriteXml,
} from './rewriter.js';

/**
 * Exports a booted CMS site into an in-memory map of rewritten static files + PublishManifest.
 */
export async function exportStaticSite({
  dispatch,
  adapter,
  version = null,
  phpVersion = null,
  siteUrl = 'http://127.0.0.1:8790',
  baseUrl = null,
  seeds = [],
  exclude = [],
  maxPages = 500,
  php = null,
  documentRoot = null,
  log = () => {},
}) {
  const started = performance.now();
  const normalizedBaseUrl = normalizeBaseUrl(baseUrl);
  const urlMode = normalizedBaseUrl ? 'base-url' : 'relative';
  const siteOrigin = new URL(siteUrl).origin;

  const adapterExcludes = [
    ...(adapter?.adminPath && adapter.adminPath !== '/' ? [adapter.adminPath] : []),
    ...(adapter?.staticExport?.exclude ?? []),
  ];
  const combinedExclude = Array.from(new Set(['/__publish', '/__sync', ...adapterExcludes, ...exclude]));

  const adapterSeeds = [
    ...(adapter?.staticExport?.seeds ?? []),
    ...(typeof adapter?.getStaticSeeds === 'function' && php
      ? (await adapter.getStaticSeeds({ php, documentRoot, url: siteUrl })) ?? []
      : []),
  ];
  const combinedSeeds = Array.from(new Set(['/', ...adapterSeeds, ...seeds]));
  const combinedOptionalSeeds = Array.from(
    new Set(['/robots.txt', '/sitemap.xml', ...(adapter?.staticExport?.optionalSeeds ?? [])])
  );

  log(`Crawling ${adapter?.label ?? 'CMS'} static pages (mode: ${urlMode})...`);

  const { files: rawFiles, sourceToOutput, pagesCount, redirects, warnings, errors } = await crawlSite({
    dispatch,
    siteUrl,
    seeds: combinedSeeds,
    optionalSeeds: combinedOptionalSeeds,
    exclude: combinedExclude,
    maxPages,
    log,
  });

  // Second pass: rewrite internal URLs in HTML, CSS, and XML now that sourceToOutput is complete.
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const rewrittenFiles = new Map();

  for (const [outputPath, entry] of rawFiles.entries()) {
    const rewriteContext = {
      currentOutputPath: outputPath,
      currentSourceUrl: entry.sourceUrl ?? new URL(entry.sourcePath, siteOrigin).href,
      siteOrigin,
      baseUrl: normalizedBaseUrl,
      urlMode,
      sourceToOutput,
    };

    let body = entry.body;

    if (entry.isHtml || isHtmlContentType(entry.contentType)) {
      body = encoder.encode(rewriteHtml(decoder.decode(entry.body), rewriteContext));
    } else if (isCssContentType(entry.contentType)) {
      body = encoder.encode(rewriteCss(decoder.decode(entry.body), rewriteContext));
    } else if (isXmlContentType(entry.contentType)) {
      body = encoder.encode(rewriteXml(decoder.decode(entry.body), rewriteContext));
    }

    rewrittenFiles.set(outputPath, {
      body,
      contentType: entry.contentType,
      sourcePath: entry.sourcePath,
      isHtml: entry.isHtml,
    });
  }

  // Emit edge-compatible _redirects (Cloudflare Pages / Netlify / Spacefast) when internal redirects were crawled.
  if (redirects.length > 0 && !rewrittenFiles.has('_redirects')) {
    const lines = redirects.map((r) => `${r.from} ${r.to} ${r.status}`);
    rewrittenFiles.set('_redirects', {
      body: encoder.encode(`${lines.join('\n')}\n`),
      contentType: 'text/plain; charset=utf-8',
      sourcePath: '/_redirects',
      isHtml: false,
    });
  }

  const durationMs = Math.round(performance.now() - started);
  const manifest = buildManifest({
    files: rewrittenFiles,
    cms: {
      name: adapter?.name ?? 'unknown',
      version: version ?? adapter?.defaultVersion ?? null,
      phpVersion: phpVersion ?? adapter?.defaultPhp ?? null,
    },
    urlMode,
    baseUrl: normalizedBaseUrl,
    stats: {
      pages: pagesCount,
      durationMs,
      redirects: redirects.length,
      warnings,
      errors,
    },
  });

  return { files: rewrittenFiles, manifest };
}

export { MANIFEST_FILENAME, buildManifest, computeManifestDiff, sha256Hex } from './manifest.js';
export {
  crawlSite,
  extractLinksFromCss,
  extractLinksFromHtml,
  extractLinksFromXml,
  isExcludedPath,
  resolveOutputCollisions,
} from './crawler.js';
export {
  getPublisher,
  listPublishers,
  localPublisher,
  registerPublisher,
} from './publisher.js';
export { spacefastPublisher } from './spacefast-publisher.js';
export {
  isCssContentType,
  isHtmlContentType,
  isXmlContentType,
  normalizeBaseUrl,
  normalizeUrlPathname,
  outputPathForUrlPath,
  rewriteCss,
  rewriteHtml,
  rewriteUrl,
  rewriteXml,
} from './rewriter.js';
