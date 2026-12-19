# Remote sync

Use `--remote-mount` to sync CMS state with a local `file://` store or a private Spacefast space. Keep a backup of your site. The synced files depend on the CMS adapter and can include the database, uploads and configuration.

## Spacefast branches

The fragment in `sf://my-cms/state#feature/v2` selects the branch. It defaults to `main`. You can also select a branch with `--remote-branch`. Use a separate local directory for each branch.

`sf fetch` looks up objects by space and path. The provider keeps `main` at its original path and stores other branches under `_cms-playground-branches/<hex-encoded-branch>/<prefix>/`. The top-level directory `_cms-playground-branches` is reserved. A pull from a missing branch returns `empty`. A push checks the revision of the selected branch only.

If an older client published a non-main branch at the original path, the new client rejects that manifest on `main`, even with `--force`. Back up the old state and push a verified local copy to the named branch. Avoid mixing client versions in the same space.

Use a dedicated private space for state. Additive publishing preserves sibling branches. When you delete a file, the next push removes it from the branch manifest and future pulls omit it. The old object can still be fetched by path. Keep public static exports in a different space.

## Sync a running site

Use `POST /__sync` on the running playground to push its current state. The server waits for active PHP requests to finish and holds later requests until sync completes. Standalone `sync` commands that write to the site or remote require the site lock. Stop the server before running them. Status and dry runs remain available.

## Recover a failed sync on exit

If `--sync-on-exit` fails, the CLI exits with a nonzero code and prints the retained site path to standard error, even with `--quiet`. In `--json` mode, read `error.recoveryPath`. A revision conflict returns exit code 30.

1. Copy the entire retained directory, including hidden files, to a permanent location before your system clears temporary files.
2. For a conflict, pull the remote state into a separate directory and reconcile the edits there. Keep the recovered copy until you have verified the result.
3. Preview the push from the reconciled directory. For a transient failure, retry from the saved copy once the provider is available. Replace the example CMS, site path and remote with yours.

```bash
npx @cms-playground/cli sync --wp --site=./recovered --remote-mount=sf://my-cms/state#main --direction=push --dry-run
```

When the preview matches your intended changes, repeat the command without `--dry-run`.
