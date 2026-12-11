import { app, type Session } from 'electron'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { durableWriteTempPath, writeFileDurable } from '../../../filesystem/durable-file-write'
import { browserSessionRegistry } from '../../sessions/profiles/browser-session-registry'
import { localBrowserProfileIdForSession } from '../../sessions/profiles/browser-session-local-profile'
import { localSshBrowserPartitionForSession } from '../../routing/local-host-partitions/local-ssh-browser-partitions'
import { browserRouteSessionRegistry } from '../../routing/sessions/browser-route-session-runtime'

/** The cookie jar a page uses, as far as the suggestion's memory is concerned. */
export type SignInImportJar = {
  /** The jar's own partition: "not now" and "imported" quiet only this jar. */
  partition: string
  /** "Don't ask" is remembered per browser profile; a paired server's other profiles by jar. */
  declineKey: string
}

const FILE_NAME = 'browser-sign-in-import-memory.json'
const MAX_SITES_PER_KEY = 500
const MAX_STORED_KEYS = 200
const ALL_SITES_KEY = '*'

type MemoryState = {
  declined: Record<string, string[]>
  /** Per partition: '*' for a full import, or a site name -> import timestamp in ms. */
  imported: Record<string, Record<string, number>>
}

const EMPTY_STATE: MemoryState = { declined: {}, imported: {} }

let filePath: string | null = null
let loaded: Promise<MemoryState> | null = null
// Each change reads the previous one's result, so overlapping writes can't drop one.
let changes: Promise<unknown> = Promise.resolve()
const quietUntilRestart = new Set<string>()

function storePath(): string {
  return filePath ?? join(app.getPath('userData'), FILE_NAME)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parse(raw: string): MemoryState {
  const parsed: unknown = JSON.parse(raw)
  if (!isObject(parsed)) {
    return EMPTY_STATE
  }
  const declined: Record<string, string[]> = {}
  for (const [key, sites] of Object.entries(isObject(parsed.declined) ? parsed.declined : {})) {
    if (Array.isArray(sites)) {
      declined[key] = sites.filter((site): site is string => typeof site === 'string')
    }
  }
  const imported: Record<string, Record<string, number>> = {}
  for (const [part, rawSites] of Object.entries(isObject(parsed.imported) ? parsed.imported : {})) {
    if (!isObject(rawSites)) {
      continue
    }
    const sites: Record<string, number> = {}
    for (const [site, at] of Object.entries(rawSites)) {
      if (typeof at === 'number' && Number.isFinite(at)) {
        sites[site] = at
      }
    }
    if (Object.keys(sites).length > 0) {
      imported[part] = sites
    }
  }
  return { declined, imported }
}

function load(path: string): Promise<MemoryState> {
  if (!loaded) {
    const attempt = readFile(path, 'utf-8')
      .then(parse)
      .catch((error: unknown): MemoryState => {
        // Missing or corrupt file means empty state; transient I/O errors must not overwrite it.
        const code = isObject(error) ? error.code : null
        if (code === 'ENOENT' || error instanceof SyntaxError) {
          return EMPTY_STATE
        }
        if (loaded === attempt) {
          loaded = null
        }
        throw error
      })
    loaded = attempt
  }
  return loaded
}

function readStateOrEmpty(): Promise<MemoryState> {
  return load(storePath()).catch((): MemoryState => EMPTY_STATE)
}

function capRecordKeys<T>(record: Record<string, T>): Record<string, T> {
  const entries = Object.entries(record)
  return entries.length > MAX_STORED_KEYS
    ? Object.fromEntries(entries.slice(-MAX_STORED_KEYS))
    : record
}

function change(apply: (state: MemoryState) => MemoryState | null): Promise<void> {
  const expectedPath = storePath()
  const run = changes.then(async () => {
    if (storePath() !== expectedPath) {
      return
    }
    let current: MemoryState
    try {
      current = await load(expectedPath)
    } catch {
      return
    }
    if (storePath() !== expectedPath) {
      return
    }
    const next = apply(current)
    if (!next) {
      return
    }
    const bounded: MemoryState = {
      declined: capRecordKeys(next.declined),
      imported: capRecordKeys(next.imported)
    }
    loaded = Promise.resolve(bounded)
    try {
      await mkdir(dirname(expectedPath), { recursive: true })
      await writeFileDurable(
        durableWriteTempPath(expectedPath),
        expectedPath,
        JSON.stringify(bounded)
      )
    } catch (error) {
      console.warn('[browser-sign-in-import] Could not save memory:', error)
    }
  })
  changes = run.catch(() => {})
  return run
}

export function configureBrowserSignInImportMemory(profileDirectory: string): void {
  filePath = join(profileDirectory, FILE_NAME)
  loaded = null
  quietUntilRestart.clear()
}

export function forgetBrowserSignInImportMemory(profileId: string): void {
  const partition = browserSessionRegistry.getProfile(profileId)?.partition
  if (partition) {
    clearQuietForPartition(partition)
  }
  void change((state) => {
    const hasDeclined = Object.hasOwn(state.declined, profileId)
    const hasImported = partition !== undefined && Object.hasOwn(state.imported, partition)
    if (!hasDeclined && !hasImported) {
      return null
    }
    const { [profileId]: _forgotten, ...declined } = state.declined
    const imported = { ...state.imported }
    if (hasImported && partition !== undefined) {
      delete imported[partition]
    }
    return { declined, imported }
  })
}

function clearQuietForPartition(partition: string): void {
  const prefix = `${partition}\u0000`
  for (const key of quietUntilRestart) {
    if (key.startsWith(prefix)) {
      quietUntilRestart.delete(key)
    }
  }
}

export function forgetSignInImportPartition(
  partition: string,
  includeDeclined: boolean = false
): void {
  clearQuietForPartition(partition)
  const routeKey = `route:${partition}`
  void change((state) => {
    const hasImported = Object.hasOwn(state.imported, partition)
    const hasDeclined = includeDeclined && Object.hasOwn(state.declined, routeKey)
    if (!hasImported && !hasDeclined) {
      return null
    }
    const { [partition]: _i, ...imported } = state.imported
    if (!hasDeclined) {
      return { declined: state.declined, imported }
    }
    const { [routeKey]: _d, ...declined } = state.declined
    return { declined, imported }
  })
}

export function forgetSignInImportSession(session: Session): void {
  const partition = signInImportJarForSession(session)?.partition
  if (partition) {
    forgetSignInImportPartition(partition, false)
  }
}

export function recordSignInCookieImport(
  partition: string,
  sites?: readonly string[],
  at: number = Date.now()
): void {
  void change((state) => {
    const prev = Object.hasOwn(state.imported, partition) ? state.imported[partition] : undefined
    const next: Record<string, number> = { ...prev }
    for (const key of sites && sites.length > 0 ? sites : [ALL_SITES_KEY]) {
      next[key] = Math.max(Object.hasOwn(next, key) ? next[key] : 0, at)
    }
    const entries = Object.entries(next)
    const bounded =
      entries.length > MAX_SITES_PER_KEY
        ? Object.fromEntries(
            entries
              .sort(([kA, a], [kB, b]) =>
                kA === ALL_SITES_KEY ? -1 : kB === ALL_SITES_KEY ? 1 : b - a
              )
              .slice(0, MAX_SITES_PER_KEY)
          )
        : next
    return { declined: state.declined, imported: { ...state.imported, [partition]: bounded } }
  })
}

export async function lastSignInCookieImportAt(
  partition: string,
  site: string
): Promise<number | null> {
  const state = await readStateOrEmpty()
  const times = Object.hasOwn(state.imported, partition) ? state.imported[partition] : undefined
  if (!times) {
    return null
  }
  const fullAt = Object.hasOwn(times, ALL_SITES_KEY) ? times[ALL_SITES_KEY] : -1
  const siteAt = Object.hasOwn(times, site) ? times[site] : -1
  const latest = Math.max(fullAt, siteAt)
  return latest >= 0 ? latest : null
}

export function signInImportJarForSession(session: Session): SignInImportJar | null {
  const ownProfileId = browserSessionRegistry.profileIdForSession(session)
  const ownProfile = ownProfileId ? browserSessionRegistry.getProfile(ownProfileId) : null
  if (ownProfileId && ownProfile) {
    return { partition: ownProfile.partition, declineKey: ownProfileId }
  }
  const routedProfileId = localBrowserProfileIdForSession(session)
  const sshPartition = localSshBrowserPartitionForSession(session)
  if (sshPartition && routedProfileId) {
    return { partition: sshPartition, declineKey: routedProfileId }
  }
  const routePartition = browserRouteSessionRegistry.getPartitionForSession(session)
  if (routePartition) {
    return { partition: routePartition, declineKey: routedProfileId ?? `route:${routePartition}` }
  }
  return null
}

export async function isSignInImportQuiet(jar: SignInImportJar, site: string): Promise<boolean> {
  if (quietUntilRestart.has(`${jar.partition}\u0000${site}`)) {
    return true
  }
  try {
    const { declined } = await load(storePath())
    return Object.hasOwn(declined, jar.declineKey) && declined[jar.declineKey].includes(site)
  } catch {
    // Fail quiet on a transient read error so we don't ignore a person's "Don't ask" choice.
    return true
  }
}

export function quietSignInImport(jar: SignInImportJar, site: string, remember: boolean): void {
  quietUntilRestart.add(`${jar.partition}\u0000${site}`)
  if (remember) {
    void change((state) => {
      const sites = Object.hasOwn(state.declined, jar.declineKey)
        ? state.declined[jar.declineKey]
        : []
      if (sites.includes(site)) {
        return null
      }
      return {
        declined: {
          ...state.declined,
          [jar.declineKey]: [...sites, site].slice(-MAX_SITES_PER_KEY)
        },
        imported: state.imported
      }
    })
  }
}
