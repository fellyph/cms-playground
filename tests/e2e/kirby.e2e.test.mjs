// Live end-to-end tests for @cms-playground/kirby via the cms-playground CLI.
// Downloads and caches the official Kirby Starterkit zip.

import assert from 'node:assert/strict';
import { checkRemoteRestore } from './remote-restore.mjs';
import { checkSiteReopen } from './site-reopen.mjs';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createTempDir, getFreePort, startCliServer } from './helpers.mjs';

describe('Kirby live E2E', () => {
  it('restores saved content on a new port from a remote mount', async () => {
    await checkRemoteRestore('kirby', {
      step: 'setSiteTitle', title: 'Saved headline',
    });
  });

  it('reopens a --site directory on another port', async () => {
    await checkSiteReopen('kirby');
  });

  it('boots real Kirby Starterkit, serves frontend and /panel, and exits cleanly', async () => {
    const port = await getFreePort();
    const server = await startCliServer(['--kirby', `--port=${port}`], {
      startupTimeoutMs: 180_000,
    });

    try {
      const homeRes = await fetch(`${server.url}/`);
      assert.equal(homeRes.status, 200);
      const homeHtml = await homeRes.text();
      assert.match(homeHtml, /<title>/i);

      const panelRes = await fetch(`${server.url}/panel/login`, { redirect: 'follow' });
      assert.equal(panelRes.status, 200);
      const panelHtml = await panelRes.text();
      assert.match(panelHtml, /kirby|panel/i);
    } finally {
      const exit = await server.stop('SIGTERM');
      assert.equal(exit.code, 0);
    }
  });

  for (const version of ['latest', '5.6.4']) {
    it(`signs in to the Panel through /__login on Kirby ${version}`, async () => {
      const port = await getFreePort();
      const server = await startCliServer([`--kirby=${version}`, '--login', `--port=${port}`], {
        startupTimeoutMs: 180_000,
      });

      try {
        const login = await fetch(`${server.url}/__login`, { redirect: 'manual' });
        assert.equal(login.status, 302);
        const cookie = login.headers.getSetCookie().map((line) => line.split(';')[0]).join('; ');

        // Kirby redirects this page to the login form without a valid session.
        const panel = await fetch(`${server.url}/panel/site`, { headers: { cookie }, redirect: 'manual' });
        assert.equal(panel.status, 200, panel.headers.get('location') ?? undefined);
      } finally {
        const exit = await server.stop('SIGTERM');
        assert.equal(exit.code, 0);
      }
    });
  }

  it('applies a Kirby Blueprint (setSiteTitle + createPage) and serves the updated title', async () => {
    const tmp = createTempDir('e2e-kirby-live-bp-');
    try {
      const bpPath = join(tmp.dir, 'blueprint.json');
      writeFileSync(
        bpPath,
        JSON.stringify({
          steps: [
            { step: 'setSiteTitle', title: 'Kirby E2E Blueprint Site' },
            { step: 'createPage', slug: 'hello-e2e', title: 'Hello E2E', template: 'default' },
          ],
        })
      );

      const port = await getFreePort();
      const server = await startCliServer(
        ['--kirby', `--port=${port}`, `--blueprint=${bpPath}`],
        { startupTimeoutMs: 180_000 }
      );

      try {
        const homeRes = await fetch(`${server.url}/`);
        assert.equal(homeRes.status, 200);
        const homeHtml = await homeRes.text();
        assert.match(homeHtml, /Kirby E2E Blueprint Site/);

        const pageRes = await fetch(`${server.url}/hello-e2e`);
        assert.equal(pageRes.status, 200);
        const pageHtml = await pageRes.text();
        assert.match(pageHtml, /Hello E2E/);
      } finally {
        const exit = await server.stop('SIGTERM');
        assert.equal(exit.code, 0);
      }
    } finally {
      tmp.cleanup();
    }
  });
});
