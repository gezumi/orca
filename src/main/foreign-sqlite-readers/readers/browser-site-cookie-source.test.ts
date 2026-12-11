import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { newestImportableCookieAt } from './browser-site-cookie-source'

const NOW = 1_800_000_000_000
const HOUR = 3_600_000
const CHROMIUM_EPOCH_OFFSET_US = 11_644_473_600_000_000n
const chromiumTime = (ms: number): bigint => BigInt(ms) * 1000n + CHROMIUM_EPOCH_OFFSET_US

function chromiumDb(
  rows: [host: string, createdMs: number, expiresMs: number, enc: string | null][]
) {
  const db = new DatabaseSync(':memory:', { readBigInts: true })
  db.exec(`CREATE TABLE cookies (creation_utc INTEGER, host_key TEXT, encrypted_value BLOB,
    expires_utc INTEGER, has_expires INTEGER)`)
  const insert = db.prepare('INSERT INTO cookies VALUES (?, ?, ?, ?, 1)')
  for (const [host, created, expires, enc] of rows) {
    insert.run(
      chromiumTime(created),
      host,
      enc === null ? null : Buffer.from(enc),
      chromiumTime(expires)
    )
  }
  return db
}

describe('newestImportableCookieAt', () => {
  it('reads Chromium creation times for the site and its subdomains, skipping what import cannot use', () => {
    const db = chromiumDb([
      ['github.com', NOW - 5 * HOUR, NOW + HOUR, 'v10xx'],
      ['.gist.github.com', NOW - 3 * HOUR, NOW + HOUR, null],
      // App-bound rows never decrypt, and expired rows never import.
      ['.github.com', NOW - HOUR, NOW + HOUR, 'v20xx'],
      ['github.com', NOW - 2 * HOUR, NOW - HOUR, 'v10xx'],
      // A look-alike host is another site; LIKE wildcards stay literal.
      ['notgithub.com', NOW, NOW + HOUR, 'v10xx'],
      ['sub.aXb.example', NOW, NOW + HOUR, 'v10xx']
    ])
    expect(newestImportableCookieAt(db, 'chrome', 'github.com', NOW)).toBe(NOW - 3 * HOUR)
    expect(newestImportableCookieAt(db, 'chrome', 'a_b.example', NOW)).toBeNull()
    expect(newestImportableCookieAt(db, 'chrome', 'gitlab.com', NOW)).toBeNull()
  })

  it('reads Firefox default-context rows in both expiry units', () => {
    for (const [schema, expiryScale] of [
      [16, 1],
      [15, 1 / 1000]
    ] as const) {
      const db = new DatabaseSync(':memory:', { readBigInts: true })
      db.exec(`CREATE TABLE moz_cookies (host TEXT, expiry INTEGER, creationTime INTEGER,
        originAttributes TEXT NOT NULL DEFAULT ''); PRAGMA user_version = ${schema}`)
      const insert = db.prepare('INSERT INTO moz_cookies VALUES (?, ?, ?, ?)')
      const expiry = Math.round((NOW + HOUR) * expiryScale)
      insert.run('.figma.com', expiry, (NOW - 2 * HOUR) * 1000, '')
      // Container cookies stay out of imports.
      insert.run('.figma.com', expiry, NOW * 1000, '^userContextId=2')
      insert.run('.figma.com', Math.round((NOW - HOUR) * expiryScale), NOW * 1000, '')
      expect(newestImportableCookieAt(db, 'firefox', 'figma.com', NOW)).toBe(NOW - 2 * HOUR)
    }
  })
})
