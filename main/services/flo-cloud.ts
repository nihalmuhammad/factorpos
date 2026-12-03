/**
 * FactorPOS never talks to FloCafe's servers: no cloud sync, relay, account
 * recovery, telemetry or PostHog analytics (blue.flopos.com, telemetry.flopos.com,
 * FloCafe's PostHog project). The cloud and telemetry code stays in place so
 * upstream merges stay small; it is cut off at the network boundary here.
 * Google Drive backups, FactorPOS updates and the FactorPOS support relay do not
 * go through these paths and keep working.
 *
 * The cut-off applies wherever FactorPOS runs as the app (Electron: the packaged
 * till and `npm run dev`). Upstream's plain-Node test suites still exercise the
 * cloud code against their own stubs.
 */
export function floCloudDisabled(
  versions: NodeJS.ProcessVersions | Record<string, string | undefined> = process.versions,
): boolean {
  return typeof versions.electron === 'string' && versions.electron.length > 0;
}

export class FloCloudDisabledError extends Error {
  readonly code = 'flo_cloud_disabled';

  constructor(feature: string) {
    super(`${feature} is not available in FactorPOS (FloCafe cloud is disabled)`);
    this.name = 'FloCloudDisabledError';
  }
}

export function assertFloCloudAllowed(feature: string): void {
  if (floCloudDisabled()) throw new FloCloudDisabledError(feature);
}
