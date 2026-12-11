import { realpathSync } from 'node:fs'
import { isAbsolute, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SiteCookieSource } from '../browser-site-cookie-source-result'
import {
  CHROMIUM_BROWSERS,
  detectFirefox,
  type DetectedBrowser
} from '../../browser/cookies/sources/browser-cookie-source-profiles'
import {
  detectInstalledBrowserByFamily,
  selectBrowserProfile
} from '../../browser/cookies/sources/browser-cookie-detection'
import { firefoxInstallLocations } from '../../browser/cookies/sources/firefox-profiles-ini'
import { createHistorySnapshot } from './browser-history-snapshot'

// Chromium counts microseconds from 1601-01-01.
const CHROMIUM_EPOCH_OFFSET_US = 11_644_473_600_000_000n

function hostFilter(column: string): string {
  return `(${column} = ? OR ${column} = ? OR ${column} LIKE ? ESCAPE '\\')`
}

function hostParams(site: string): string[] {
  const escaped = site.replace(/[\\%_]/g, '\\$&')
  return [site, `.${site}`, `%.${escaped}`]
}

function columnsOf(db: DatabaseSync, table: string): Set<string> {
  return new Set(
    db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .flatMap((column) => (typeof column.name === 'string' ? [column.name] : []))
  )
}

function newestChromiumCookieAt(db: DatabaseSync, site: string, nowMs: number): number | null {
  const nowUs = BigInt(nowMs) * 1000n + CHROMIUM_EPOCH_OFFSET_US
  const unexpired = columnsOf(db, 'cookies').has('has_expires')
    ? '(has_expires = 0 OR expires_utc > ?)'
    : '(expires_utc = 0 OR expires_utc > ?)'
  // Why skip v20: app-bound rows can't be decrypted, so they'd import nothing (scan-source-rows.ts).
  const row = db
    .prepare(
      `SELECT MAX(creation_utc) AS newest FROM cookies WHERE ${hostFilter('host_key')} AND ${unexpired}
       AND COALESCE(substr(encrypted_value, 1, 3), X'') != CAST('v20' AS BLOB)`
    )
    .get(...hostParams(site), nowUs)
  const newest = row?.newest
  return typeof newest === 'bigint' && newest > CHROMIUM_EPOCH_OFFSET_US
    ? Number((newest - CHROMIUM_EPOCH_OFFSET_US) / 1000n)
    : null
}

function newestFirefoxCookieAt(db: DatabaseSync, site: string, nowMs: number): number | null {
  // Firefox 142 (schema 16) stores expiry in milliseconds; older schemas in seconds.
  const expiryMs =
    'CASE WHEN (SELECT user_version FROM pragma_user_version) >= 16 THEN expiry ELSE expiry * 1000 END'
  // Import takes only the default context (no containers or private browsing).
  const defaultContext = columnsOf(db, 'moz_cookies').has('originAttributes')
    ? "AND originAttributes = ''"
    : ''
  const row = db
    .prepare(
      `SELECT MAX(creationTime) AS newest FROM moz_cookies WHERE ${hostFilter('host')} AND ${expiryMs} > ? ${defaultContext}`
    )
    .get(...hostParams(site), nowMs)
  const newest = row?.newest
  return typeof newest === 'bigint' && newest > 0n ? Number(newest / 1000n) : null
}

/** When a source profile last wrote a cookie Orca could import for the site; null if it has none. */
export function newestImportableCookieAt(
  db: DatabaseSync,
  browserFamily: string,
  site: string,
  nowMs: number
): number | null {
  return browserFamily === 'firefox'
    ? newestFirefoxCookieAt(db, site, nowMs)
    : newestChromiumCookieAt(db, site, nowMs)
}

function readProfile(
  cookiesPath: string,
  browserFamily: string,
  site: string,
  nowMs: number
): number | null {
  let snapshot: { databasePath: string; cleanup: () => void } | null = null
  try {
    // A copy, because the browser may hold its database locked while it runs.
    snapshot = createHistorySnapshot(cookiesPath)
    const db = new DatabaseSync(snapshot.databasePath, { readOnly: true, readBigInts: true })
    try {
      return newestImportableCookieAt(db, browserFamily, site, nowMs)
    } finally {
      db.close()
    }
  } catch {
    return null
  } finally {
    try {
      snapshot?.cleanup()
    } catch {
      /* best-effort snapshot cleanup */
    }
  }
}

// Real paths, so a symlink inside Firefox's folder can't lead somewhere else.
function realPathOrNull(path: string | undefined): string | null {
  try {
    return path === undefined ? null : realpathSync(path)
  } catch {
    return null
  }
}

/** Firefox profiles kept elsewhere (Documents, external disks) could raise an OS access prompt. */
function isUnderBrowserRoot(browser: DetectedBrowser, directory: string): boolean {
  if (browser.family !== 'firefox') {
    return true
  }
  const folder = realPathOrNull(browser.profileFolders?.get(directory))
  return (
    folder !== null &&
    firefoxInstallLocations().some(({ iniDir }) => {
      const root = realPathOrNull(iniDir)
      const rel = root === null ? '' : relative(root, folder)
      return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
    })
  )
}

async function detectSourceBrowsers(): Promise<DetectedBrowser[]> {
  // Why no Safari: reading its container can raise a macOS privacy prompt, never acceptable unasked.
  const found = await Promise.all([
    ...CHROMIUM_BROWSERS.map((browser) =>
      detectInstalledBrowserByFamily(browser.family).catch(() => null)
    ),
    detectFirefox().catch(() => null)
  ])
  return found.filter((browser): browser is DetectedBrowser => browser !== null)
}

/** The profile on this computer that most recently wrote importable cookies for the site. */
export async function readBrowserSiteCookieSource(
  site: string,
  nowMs: number
): Promise<SiteCookieSource | null> {
  let best: SiteCookieSource | null = null
  for (const browser of await detectSourceBrowsers()) {
    const directories = (
      browser.profiles.length
        ? browser.profiles.map((profile) => profile.directory)
        : [browser.selectedProfile]
    ).filter((directory) => isUnderBrowserRoot(browser, directory))
    for (const directory of directories) {
      const selected = await selectBrowserProfile(browser, directory).catch(() => null)
      const newest = selected
        ? readProfile(selected.cookiesPath, browser.family, site, nowMs)
        : null
      if (newest !== null && (!best || newest > best.newestCookieAt)) {
        best = {
          browserFamily: browser.family,
          browserLabel: browser.label,
          profileDirectory: directory,
          profileName:
            browser.profiles.find((profile) => profile.directory === directory)?.name ?? directory,
          newestCookieAt: newest
        }
      }
    }
  }
  return best
}
