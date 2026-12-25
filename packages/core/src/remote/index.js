// Remote CMS state mount/sync primitives and built-in providers (file://, spacefast://).

import { fileProvider } from './file-provider.js';
import { registerRemoteProvider } from './registry.js';
import { spacefastProvider } from './spacefast-provider.js';

registerRemoteProvider(fileProvider);
registerRemoteProvider(spacefastProvider);

export { writeFileAtomic } from '../files.js';
export { fileProvider } from './file-provider.js';
export {
  getRemoteProvider,
  listRemoteProviders,
  registerRemoteProvider,
  resolveRemoteProvider,
  unregisterRemoteProvider,
} from './registry.js';
export {
  appendSfCommonFlags,
  parseSpacefastReceipt,
  runSfCommand,
  spacefastProvider,
} from './spacefast-provider.js';
export { formatRemoteLocation, parseRemoteMountSpec } from './spec.js';
export {
  DEFAULT_CMS_STATE_PATHS,
  REMOTE_META_FILENAME,
  STATE_MANIFEST_FILENAME,
  buildStateManifest,
  checkpointSqliteDatabases,
  computeStateDiff,
  computeStateRevision,
  copyStateFiles,
  removeDeletedStateFiles,
  resolveAdapterStatePaths,
  resolveSafePath,
  scanStateDirectory,
  sha256File,
} from './state.js';
export { createRemoteSyncSession } from './sync.js';
