# FactorPOS releases and shop updates

Shop PCs update over the internet from this repository's GitHub Releases. The
in-app updater (electron-updater) checks for a new version shortly after the
app starts, from **Help → Check for Updates**, and from **Settings → About**.
It downloads the update in the background and shows "Version X is ready to
install". Nothing installs until someone chooses **Install Windows POS
Update → Restart Now** and enters the Master PIN, so updates can wait until
the shop is closed.

## Editions

Each release builds two Windows installers from the same code (`shared/edition.ts`):

| Edition | Installer | Customer bill | Updates from |
|---|---|---|---|
| KOT (existing shops) | `factorpos-<version>-win-x64.exe`, app "FactorPOS" | Compact token ORDER NOTE (or classic); token on screens; no ZATCA | The versioned release (`latest.yml` / `beta.yml`) |
| ZATCA | `factorpos-zatca-<version>-win-x64.exe`, app "FactorPOS ZATCA" | ZATCA Phase 2 simplified tax invoice only; no token; ZATCA settings, review page and alerts | The fixed prerelease `zatca-updates` (its own `latest.yml` / `beta.yml`) |

Both print kitchen KOT tickets the same way. The editions are separate apps: own app
ID, install folder, data folder (`%APPDATA%\factorpos` and `%APPDATA%\FactorPOS ZATCA`)
and update feed, so a till never changes edition on update. Install one edition per
PC: both use port 3001. Moving a shop to the other edition means a fresh install of
that edition (its data starts empty).

## What happens when an update is installed

1. The Master PIN is checked.
2. FactorPOS takes a database backup (`flo-backup-*.db` in the app's backups
   folder, listed under **Settings → Database tools**). If the backup fails,
   the update is **not** installed and the current version keeps running.
3. The app shuts down cleanly, the installer runs, and the new version
   starts. If the database schema changes, the new version also takes its own
   pre-migration backup before migrating.

The database, backups and settings live in the user's AppData folder, outside
the program files, so installing an update never replaces them.

## Channels

| Version in `package.json` | Git tag | Who gets it |
|---|---|---|
| `X.Y.Z` | `vX.Y.Z` | Every shop PC (stable channel) |
| `X.Y.Z-beta.N` | `vX.Y.Z-beta.N` | Only PCs with **Settings → About → Beta updates** switched on (the pilot PC) |

Other prerelease names (for example `-dev.N` from the Windows Test Installer
workflow) are never offered as updates; PCs running them follow the stable
channel.

## Making a release

Two repository secrets must exist first, or the workflow stops before building:
`FACTORPOS_SUPPORT_TICKET_URL` and `FACTORPOS_SUPPORT_TICKET_SECRET`, the
Submit Ticket endpoint (setup in `scripts/support-ticket-apps-script/README.md`).

Optional secrets, baked into the installer when set: `GOOGLE_DRIVE_CLIENT_ID` and
`GOOGLE_DRIVE_CLIENT_SECRET` (Google Drive backups), and `FACTORPOS_ERROR_LOG_EMAIL`,
the address Email Error Log drafts are sent to. Without it the draft opens with an
empty To line. Keep shop and owner details in secrets, never in this public repository.

Run the tests locally first (`npm run lint`, `npm test`). Then, on an
up-to-date `main`:

```sh
npm version 3.9.1-beta.1 --no-git-tag-version   # or 3.9.1 for all shops
git commit -am "chore(release): 3.9.1-beta.1"
git tag v3.9.1-beta.1
git push origin main v3.9.1-beta.1
```

The tag starts the **FactorPOS Release** workflow
(`.github/workflows/factorpos-release.yml`). It:

1. checks that the tag matches `package.json`;
2. at the same time, on separate runners:
   - runs lint, the build and the `npm test` pretest checks on Linux;
   - makes sure the core test suite (the rest of `npm test`) passed for this
     exact commit (see below);
   - builds the unsigned Windows installer of each edition, checks the update
     file (`latest.yml` or `beta.yml`) and its SHA-512 checksum, installs the
     build on a Windows runner and waits for the app to report healthy;
3. once all of that has passed, publishes a GitHub Release with the
   installers, blockmap, update file and `SHA256SUMS.txt` /
   `SHA256SUMS-zatca.txt`, and refreshes the ZATCA edition's `zatca-updates`
   feed (its installer, blockmap and `latest.yml` / `beta.yml` only).

If any step fails, nothing is published. A release that already exists is
never overwritten: bump the version and tag again.

### How the core test suite is checked

`CI` (`.github/workflows/ci.yml`) runs the core test suite in four shards on
every push to `main`. If the tagged commit is on `main`, the release workflow
waits for that commit's `CI` run (job "Look up CI results for this commit",
`scripts/factorpos-release/ci-evidence.cjs`) and accepts it only when the run
succeeded and all four "Core Test Suite" shards actually ran and passed. It
only reads the results; it never re-runs or changes anything.

Otherwise (the tag is not on `main`, `CI` failed or was cancelled, path
filtering skipped the shards, or the lookup fails), the release runs the same
four shards itself. The "Test gate" job then needs lint, build, pretest and
either result before publishing.

Expected time from tag to published release:

| Case | Before | Now |
| --- | --- | --- |
| Tag pushed with the merge to `main` (CI still running) | ~30 min | ~9–10 min: waits for `CI` (~8 min), installers build meanwhile |
| Tag on a commit whose `CI` already passed | ~30 min | ~6–7 min: installer builds (~5 min) plus publish |
| No usable `CI` result | ~30 min | ~9–10 min: four test shards (longest ~8 min) alongside the builds |

Tags must start with `v`. Upstream FloCafe's `release.yml` listens for tags
that start with a digit and builds platforms FactorPOS doesn't ship.

### Recommended rollout

1. Tag a beta (`v3.9.1-beta.1`). The pilot PC, with the beta channel on,
   updates. Test orders, receipts, KOT, the cash drawer and end of day there.
2. If it's good, tag the stable version (`v3.9.1`). The other shop PCs offer
   the update; install it outside trading hours.
3. Keep the previous release on GitHub. To roll back a shop, download that
   release's installer and run it over the current version (see below).

The stable build is a fresh build of the same commit, not the exact beta
binary.

## Installing or reinstalling by hand

From the release page, download `factorpos-<version>-win-x64.exe` (KOT edition) or
`factorpos-zatca-<version>-win-x64.exe` (ZATCA edition) and run it.
Installers are **unsigned** for now, so Windows SmartScreen shows
"Windows protected your PC": choose **More info → Run anyway**. The
`SHA256SUMS.txt` file lists the expected checksum
(`Get-FileHash .\factorpos-<version>-win-x64.exe` in PowerShell).

Updates installed by the app don't go through SmartScreen. The updater checks
each download against the SHA-512 in `latest.yml` over HTTPS.

## Checking a shop PC

- Version: **Help → About**.
- Updater config: `%LOCALAPPDATA%\Programs\FactorPOS\resources\app-update.yml`
  should name `owner: nihalmuhammad` and `repo: factorpos`. On the ZATCA edition,
  `%LOCALAPPDATA%\Programs\FactorPOS ZATCA\resources\app-update.yml` should name the
  `zatca-updates` URL.
- Update log: **Help → Open Logs Folder**, then search for `[Update]`.

## Not done yet

- Windows code signing (owner decision 2026-11-09: unsigned for now).
- A promotion step that ships the exact beta binary as stable.
