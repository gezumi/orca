import { randomUUID } from 'node:crypto'
import type { WebContents } from 'electron'
import {
  BROWSER_SIGN_IN_IMPORT_OFFER_CHANGED_CHANNEL,
  type BrowserSignInImportOffer,
  type BrowserSignInImportOfferAction,
  type BrowserSignInImportOfferChangedEvent
} from '../../../../shared/browser/cookies/browser-sign-in-import-offer'
import { browserManager } from '../../guest-lifecycle/manager/browser-manager'
import {
  onBrowserGuestSemanticVisibilityChanged,
  readBrowserGuestSemanticVisibility
} from '../../guest-lifecycle/manager/registration/browser-guest-idle-protection'
import { pageShowsSignInField, signInPageMatch } from './browser-sign-in-page'
import { findSiteCookieSource, forgetSiteCookieSource } from './browser-sign-in-import-sources'
import {
  isSignInImportQuiet,
  lastSignInCookieImportAt,
  quietSignInImport,
  signInImportJarForSession,
  type SignInImportJar
} from './browser-sign-in-import-memory'
import {
  browserSignInImportEnabled as suggestionsEnabled,
  markBrowserSignInImportOffersLoaded
} from './browser-sign-in-import-settings'

type PublishedOffer = {
  offer: BrowserSignInImportOffer
  renderer: WebContents
  jar: SignInImportJar
  guestId: number
}

const SETTLE_DELAY_MS = 300
// Single-page sign-in forms often render after the load event.
const LATE_FORM_RECHECK_MS = 1500

const publishedByPageId = new Map<string, PublishedOffer>()
const pendingTimerByGuestId = new Map<number, ReturnType<typeof setTimeout>>()
// Bumped by every navigation and evaluation, so only the newest evaluation of a guest publishes.
const generationByGuestId = new Map<number, number>()
const attachedGuestIds = new Set<number>()

markBrowserSignInImportOffersLoaded()
// Hidden or newly-registered sign-in tabs defer scanning until the person actually views them.
onBrowserGuestSemanticVisibilityChanged((guest) => {
  if (!guest.isDestroyed() && attachedGuestIds.has(guest.id)) {
    if (readBrowserGuestSemanticVisibility(guest) === true) {
      if (!guest.isLoadingMainFrame()) {
        schedule(guest)
      }
    } else {
      clearTimeout(pendingTimerByGuestId.get(guest.id))
      pendingTimerByGuestId.delete(guest.id)
    }
  }
})

function send(renderer: WebContents, event: BrowserSignInImportOfferChangedEvent): void {
  try {
    if (!renderer.isDestroyed()) {
      renderer.send(BROWSER_SIGN_IN_IMPORT_OFFER_CHANGED_CHANNEL, event)
    }
  } catch {
    // The renderer can go between the check and the send.
  }
}

function withdrawForGuest(guestId: number): void {
  for (const [browserPageId, published] of publishedByPageId) {
    if (published.guestId === guestId) {
      publishedByPageId.delete(browserPageId)
      send(published.renderer, { browserPageId, offer: null })
    }
  }
}

function nextGeneration(guestId: number): number {
  const generation = (generationByGuestId.get(guestId) ?? 0) + 1
  generationByGuestId.set(guestId, generation)
  return generation
}

function stillOfferable(guest: WebContents, site: string, generation: number): boolean {
  return (
    !guest.isDestroyed() &&
    generationByGuestId.get(guest.id) === generation &&
    suggestionsEnabled() &&
    readBrowserGuestSemanticVisibility(guest) === true &&
    !browserManager.isAgentLeadingGuest(guest.id) &&
    signInPageMatch(guest.getURL())?.site === site
  )
}

async function evaluate(guest: WebContents): Promise<void> {
  if (guest.isDestroyed() || readBrowserGuestSemanticVisibility(guest) !== true) {
    return
  }
  const match = suggestionsEnabled() ? signInPageMatch(guest.getURL()) : null
  if (!match) {
    withdrawForGuest(guest.id)
    return
  }
  const { site } = match
  const context = browserManager.getRendererContextForGuest(guest.id)
  // Never on pages an agent drives or drove since the person last touched them.
  if (!context || browserManager.isAgentLeadingGuest(guest.id)) {
    return
  }
  if (publishedByPageId.get(context.browserPageId)?.offer.site === site) {
    return
  }
  const generation = nextGeneration(guest.id)
  const jar = signInImportJarForSession(guest.session)
  if (!jar || (await isSignInImportQuiet(jar, site))) {
    return
  }
  if (match.needsField && !(await pageShowsSignInField(guest))) {
    await new Promise((resolve) => setTimeout(resolve, LATE_FORM_RECHECK_MS))
    if (!stillOfferable(guest, site, generation) || !(await pageShowsSignInField(guest))) {
      return
    }
  }
  const source = await findSiteCookieSource(site)
  if (!source) {
    return
  }
  // Nothing new since this jar last imported: what it got already didn't sign the person in.
  const lastImportAt = await lastSignInCookieImportAt(jar.partition, site)
  if (lastImportAt !== null && source.newestCookieAt <= lastImportAt) {
    return
  }
  const current = browserManager.getRendererContextForGuest(guest.id)
  if (
    !current ||
    current.browserPageId !== context.browserPageId ||
    !stillOfferable(guest, site, generation) ||
    (await isSignInImportQuiet(jar, site)) ||
    publishedByPageId.get(current.browserPageId)?.offer.site === site
  ) {
    return
  }
  const { newestCookieAt: _newest, ...offerSource } = source
  const offer: BrowserSignInImportOffer = { offerId: randomUUID(), site, source: offerSource }
  publishedByPageId.set(current.browserPageId, {
    offer,
    renderer: current.renderer,
    jar,
    guestId: guest.id
  })
  send(current.renderer, { browserPageId: current.browserPageId, offer })
}

function schedule(guest: WebContents): void {
  clearTimeout(pendingTimerByGuestId.get(guest.id))
  pendingTimerByGuestId.delete(guest.id)
  if (guest.isDestroyed() || !suggestionsEnabled()) {
    if (!guest.isDestroyed()) {
      withdrawForGuest(guest.id)
    }
    return
  }
  const match = signInPageMatch(guest.getURL())
  if (!match) {
    withdrawForGuest(guest.id)
    return
  }
  if (readBrowserGuestSemanticVisibility(guest) !== true) {
    return
  }
  const context = browserManager.getRendererContextForGuest(guest.id)
  if (context && publishedByPageId.get(context.browserPageId)?.offer.site === match.site) {
    return
  }
  pendingTimerByGuestId.set(
    guest.id,
    setTimeout(() => {
      pendingTimerByGuestId.delete(guest.id)
      void evaluate(guest).catch(() => {})
    }, SETTLE_DELAY_MS)
  )
}

/** Watches a browsing guest for sign-in pages; cheap until a visible URL looks like one. */
export function attachBrowserSignInImportGuest(guest: WebContents): void {
  const guestId = guest.id
  attachedGuestIds.add(guestId)
  guest.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) {
      clearTimeout(pendingTimerByGuestId.get(guestId))
      pendingTimerByGuestId.delete(guestId)
      nextGeneration(guestId)
      withdrawForGuest(guestId)
    }
  })
  guest.on('did-stop-loading', () => schedule(guest))
  guest.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
    if (isMainFrame) {
      schedule(guest)
    }
  })
  guest.once('destroyed', () => {
    attachedGuestIds.delete(guestId)
    clearTimeout(pendingTimerByGuestId.get(guestId))
    pendingTimerByGuestId.delete(guestId)
    generationByGuestId.delete(guestId)
    withdrawForGuest(guestId)
  })
  if (!guest.isLoadingMainFrame() && guest.getURL()) {
    schedule(guest)
  }
}

export function listBrowserSignInImportOffers(
  renderer: WebContents
): BrowserSignInImportOfferChangedEvent[] {
  const events: BrowserSignInImportOfferChangedEvent[] = []
  for (const [browserPageId, published] of publishedByPageId) {
    if (published.renderer.id === renderer.id) {
      events.push({ browserPageId, offer: published.offer })
    }
  }
  return events
}

export function respondToBrowserSignInImportOffer(
  renderer: WebContents,
  args: { browserPageId: string; offerId: string; action: BrowserSignInImportOfferAction }
): boolean {
  const published = publishedByPageId.get(args.browserPageId)
  if (
    !published ||
    published.renderer.id !== renderer.id ||
    published.offer.offerId !== args.offerId
  ) {
    return false
  }
  publishedByPageId.delete(args.browserPageId)
  quietSignInImport(published.jar, published.offer.site, args.action === 'never')
  if (args.action === 'imported') {
    forgetSiteCookieSource(published.offer.site)
  }
  return true
}
