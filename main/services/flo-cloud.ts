/**
 * FactorPOS never talks to FloCafe's servers: no cloud sync, relay, account
 * recovery or telemetry (blue.flopos.com, telemetry.flopos.com). PostHog analytics
 * needs a project token, and FactorPOS release builds ship none
 * (factorpos-release.yml sets no POSTHOG_PROJECT_TOKEN). The cloud and telemetry code stays in place so
 * upstream merges stay small; it is cut off at the network boundary here.
 * Google Drive backups, FactorPOS updates and the FactorPOS support relay do not
 * go through these paths and keep working.
 *
 * The cut-off applies in the app's Electron main process (`process.type ===
 * 'browser'`: the packaged till and `npm run dev`). Test suites, including those run
 * through Electron's binary as plain Node, still exercise the cloud code against
 * their own stubs.
 */
export function floCloudDisabled(
  proc: { type?: string } = process as NodeJS.Process & { type?: string },
): boolean {
  return proc.type === 'browser';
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
