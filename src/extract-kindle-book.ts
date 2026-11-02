import 'dotenv/config'

import fs from 'node:fs/promises'
import path from 'node:path'

import type { SetRequired } from 'type-fest'
import { input } from '@inquirer/prompts'
import delay from 'delay'
import pRace from 'p-race'
// import { chromium } from 'playwright'
import { chromium } from 'patchright'
import sharp from 'sharp'

import type {
  AmazonRenderLocationMap,
  AmazonRenderToc,
  AmazonRenderTocItem,
  BookMetadata,
  TocItem
} from './types'
import { parsePageNav, parseTocItems } from './playwright-utils'
import {
  assert,
  extractTar,
  getEnv,
  hashObject,
  normalizeAuthors,
  normalizeBookMetadata,
  parseJsonpResponse,
  tryReadJsonFile
} from './utils'

// Block amazon analytics requests
// (not strictly necessary, but adblockers do this by default anyway and it
// makes the script run a bit faster)
const urlRegexBlacklist = [
  /unagi-\w+\.amazon\.com/i, // 'unagi-na.amazon.com'
  /m\.media-amazon\.com.*\/showads/i,
  /fls-na\.amazon\.com.*\/remote-weblab-triggers/i
]

type RENDER_METHOD = 'screenshot' | 'blob'
const renderMethod: RENDER_METHOD = 'blob'

async function main() {
  const asin = getEnv('ASIN')
  const amazonEmail = getEnv('AMAZON_EMAIL')
  const amazonPassword = getEnv('AMAZON_PASSWORD')
  assert(asin, 'ASIN is required')
  assert(amazonEmail, 'AMAZON_EMAIL is required')
  assert(amazonPassword, 'AMAZON_PASSWORD is required')
  const asinL = asin.toLowerCase()

  const outDir = path.join('out', asin)
  const userDataDir = path.join(outDir, 'data')
  const pageScreenshotsDir = path.join(outDir, 'pages')
  const metadataPath = path.join(outDir, 'metadata.json')
  await fs.mkdir(userDataDir, { recursive: true })
  await fs.mkdir(pageScreenshotsDir, { recursive: true })

  const krRendererMainImageSelector = '#kr-renderer .kg-full-page-img img'
  const bookReaderUrl = `https://read.amazon.com/?asin=${asin}`

  const result: SetRequired<Partial<BookMetadata>, 'pages' | 'nav'> = {
    pages: [],
    // locationMap: { locations: [], navigationUnit: [] },
    nav: {
      startPosition: -1,
      endPosition: -1,
      startContentPosition: -1,
      startContentPage: -1,
      endContentPosition: -1,
      endContentPage: -1,
      totalNumPages: -1,
      totalNumContentPages: -1
    }
  }

  const deviceScaleFactor = 2
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    executablePath:
      '/Users/Tyson-Jue/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args: [
      // hide chrome's crash restore popup
      '--hide-crash-restore-bubble',
      // disable chrome's password autosave popups
      '--disable-features=PasswordAutosave',
      // disable chrome's passkey popups
      '--disable-features=WebAuthn',
      // disable chrome creating 1GB temp directories on each run
      '--disable-features=MacAppCodeSignClone'
    ],
    ignoreDefaultArgs: [
      // disable chrome's default automation detection flag
      '--enable-automation',
      // adding this cause chrome shows a weird admin popup without it
      '--no-sandbox',
      // adding this cause chrome shows a weird admin popup without it
      '--disable-blink-features=AutomationControlled'
    ],
    // bypass amazon's default content security policy which allows us to inject
    // our own scripts into the page
    bypassCSP: true,
    deviceScaleFactor,
    viewport: { width: 1280, height: 720 }
  })

  const page = context.pages()[0] ?? (await context.newPage())

  // On repeat runs against the same persistent session, the reader's SPA can
  // skip re-issuing the startReading/YJmetadata calls that populate
  // result.info/result.meta, even after a hard reload -- observed live:
  // "expected book info to be initialized" on every restart after the first
  // cold-session run. Disabling the HTTP cache entirely (via CDP, not just a
  // reload) forces those calls to hit network fresh every time, without
  // touching cookies/login state.
  const cdpSession = await context.newCDPSession(page)
  await cdpSession.send('Network.setCacheDisabled', { cacheDisabled: true })

  await page.route('**/*', async (route) => {
    const urlString = route.request().url()
    for (const regex of urlRegexBlacklist) {
      if (regex.test(urlString)) {
        return route.abort()
      }
    }

    return route.continue()
  })

  page.on('response', async (response) => {
    try {
      const status = response.status()

      // DEBUG: visibility into the startReading call regardless of status,
      // to diagnose "expected book info to be initialized".
      if (response.url().includes('/service/mobile/reader/startReading')) {
        console.warn('DEBUG startReading response', {
          status,
          url: response.url()
        })
      }

      if (status !== 200) {
        return
      }

      const url = new URL(response.url())
      if (url.pathname.endsWith('YJmetadata.jsonp')) {
        const body = await response.text()
        const metadata = parseJsonpResponse<any>(body)
        if (metadata.asin !== asin) return

        delete metadata.cpr
        if (Array.isArray(metadata.authorsList)) {
          metadata.authorsList = normalizeAuthors(metadata.authorsList)
        }

        if (!result.meta) {
          console.warn('book meta', metadata)
          result.meta = metadata
        }
      } else if (
        url.hostname === 'read.amazon.com' &&
        url.searchParams.get('asin')?.toLowerCase() === asinL
      ) {
        if (url.pathname === '/service/mobile/reader/startReading') {
          const body: any = await response.json()
          delete body.karamelToken
          delete body.metadataUrl
          delete body.YJFormatVersion
          if (!result.info) {
            console.warn('book info', body)
          }
          result.info = body
        } else if (url.pathname === '/renderer/render') {
          // TODO: these TAR files have some useful metadata that we could use...
          const params = Object.fromEntries(url.searchParams.entries())
          const hash = hashObject(params)
          const renderDir = path.join(userDataDir, 'render', hash)
          await fs.mkdir(renderDir, { recursive: true })
          const body = await response.body()
          const tempDir = await extractTar(body, { cwd: renderDir })
          const { startingPosition, skipPageCount, numPage } = params
          console.log('RENDER TAR', tempDir, {
            startingPosition,
            skipPageCount,
            numPage
          })

          const locationMap = await tryReadJsonFile<AmazonRenderLocationMap>(
            path.join(renderDir, 'location_map.json')
          )
          if (locationMap) {
            result.locationMap = locationMap

            for (const navUnit of result.locationMap.navigationUnit) {
              // Front-matter pages are sometimes labeled with roman numerals
              // (e.g. "i", "ii") rather than arabic numerals -- leave those
              // unparsed rather than aborting the whole location map.
              const page = Number.parseInt(navUnit.label, 10)
              if (!Number.isNaN(page)) {
                navUnit.page = page
              }
            }
          }

          const metadata = await tryReadJsonFile<any>(
            path.join(renderDir, 'metadata.json')
          )
          if (metadata) {
            result.nav.startPosition = metadata.firstPositionId
            result.nav.endPosition = metadata.lastPositionId
          }

          const rawToc = await tryReadJsonFile<AmazonRenderToc>(
            path.join(renderDir, 'toc.json')
          )
          if (rawToc && result.locationMap && !result.toc) {
            const toc: TocItem[] = []

            for (const rawTocItem of rawToc) {
              toc.push(...getTocItems(rawTocItem, { depth: 0 }))
            }

            result.toc = toc
          }

          // TODO: `page_data_0_5.json` has start/end/words for each page in this render batch
          // const toc = JSON.parse(
          //   await fs.readFile(path.join(tempDir, 'toc.json'), 'utf8')
          // )
          // console.warn('toc', toc)
        }
      }
    } catch (err: any) {
      // DEBUG: this handler was silently swallowing all errors before.
      console.warn('DEBUG response handler error', err?.message, response.url())
    }
  })

  // Only used for the 'blob' render method
  const capturedBlobs = new Map<
    string,
    {
      type: string
      base64: string
    }
  >()

  if (renderMethod === 'blob') {
    await page.exposeFunction('nodeLog', (...args: any[]) => {
      console.error('[page]', ...args)
    })

    await page.exposeBinding('captureBlob', (_source, url, payload) => {
      capturedBlobs.set(url, payload)
    })

    await context.addInitScript(() => {
      const origCreateObjectURL = URL.createObjectURL.bind(URL)
      URL.createObjectURL = function (blob: Blob) {
        // TODO: filter for image/png blobs? since those are the only ones we're using
        // (haven't found this to be an issue in practice)
        const type = blob.type || 'application/octet-stream'
        const url = origCreateObjectURL(blob)
        // nodeLog('createObjectURL', url, type, blob.size)

        // Snapshot blob bytes immediately because kindle's renderer revokes
        // them immediately after they're used.
        ;(async () => {
          const buf = await blob.arrayBuffer()
          // store raw base64 (not data URL) to keep payload small
          let binary = ''
          const bytes = new Uint8Array(buf)
          for (const byte of bytes) {
            // eslint-disable-next-line unicorn/prefer-code-point
            binary += String.fromCharCode(byte)
          }

          const base64 = btoa(binary)

          // @ts-expect-error captureBlob
          captureBlob(url, { type, base64 })
        })()

        return url
      }
    })
  }

  // Try going directly to the book reader page if we're already authenticated.
  // Otherwise wait for the signin page to load.
  await Promise.any([
    page.goto(bookReaderUrl, { timeout: 30_000 }),
    page.waitForURL('**/ap/signin', { timeout: 30_000 })
  ])

  // If we're on the signin page, start the authentication flow.
  if (/\/ap\/signin/g.test(new URL(page.url()).pathname)) {
    await page.locator('input[type="email"]').fill(amazonEmail)
    await page.locator('input[type="submit"]').click()

    await page.locator('input[type="password"]').fill(amazonPassword)
    // await page.locator('input[type="checkbox"]').click()
    await page.locator('input[type="submit"]').click()

    if (!/\/kindle-library/g.test(new URL(page.url()).pathname)) {
      const code = await input({
        message: '2-factor auth code?'
      })

      // Only enter 2-factor auth code if needed
      if (code) {
        const otpInput = page.locator('input[type="tel"]')
        await otpInput.fill(code)
        // The submit button click can fail either because Amazon already
        // auto-submitted (button gone) or because the click genuinely never
        // landed (code typed but never submitted) -- these look identical
        // from the click alone, so don't assume success either way. Fall
        // back to pressing Enter, then verify navigation actually left
        // /ap/signin before treating auth as complete.
        await page
          .locator(
            'input[type="submit"][aria-labelledby="cvf-submit-otp-button-announce"]'
          )
          .click({ timeout: 5000 })
          .catch(async (err: any) => {
            console.warn(
              'OTP submit button click failed, falling back to Enter key:',
              err.message
            )
            await otpInput.press('Enter').catch(() => {})
          })

        await page
          .waitForURL((url) => !/\/ap\/signin/.test(url.pathname), {
            timeout: 15_000
          })
          .catch(() => {
            throw new Error(
              `2FA submission did not navigate away from sign-in (still on ${page.url()}) -- the code may have been wrong or expired`
            )
          })
      }
    }

    if (!page.url().includes(bookReaderUrl)) {
      await page.goto(bookReaderUrl)
    }
  } else {
    // Already authenticated via the persistent session -- the reader SPA
    // keeps its own app-level state (IndexedDB/localStorage) about this
    // book across restarts and, when present, skips re-issuing the
    // startReading/YJmetadata calls that populate result.info/result.meta
    // entirely -- even after a hard reload with the HTTP cache disabled.
    // `result.meta` (title/authors) IS consumed downstream, so clear the
    // reader's app storage (but not cookies, to preserve login) before
    // reloading, forcing it to treat this as a fresh book open.
    await cdpSession.send('Storage.clearDataForOrigin', {
      origin: 'https://read.amazon.com',
      storageTypes: 'indexeddb,local_storage,cache_storage,service_workers'
    })
    await page.reload({ waitUntil: 'load' })
  }

  async function updateSettings() {
    console.log('Looking for Reader settings button')
    const settingsButton = page
      .locator(
        'ion-button[aria-label="Reader settings"], ' +
          'button[aria-label="Reader settings"]'
      )
      .first()
    await settingsButton.waitFor({ timeout: 30_000 })
    console.log('Clicking Reader settings')
    await settingsButton.click()
    await delay(500)

    // Change font to Amazon Ember
    // My hypothesis is that this font will be easier for OCR to transcribe...
    // TODO: evaluate different fonts & settings
    console.log('Changing font to Amazon Ember')
    await page.locator('#AmazonEmber').click()
    await delay(200)

    // Change layout to single column
    console.log('Changing to single column layout')
    await page
      .locator('[role="radiogroup"][aria-label$=" columns"]', {
        hasText: 'Single Column'
      })
      .click()
    await delay(200)

    console.log('Closing settings')
    await settingsButton.click()
    await delay(500)
  }

  async function goToPage(pageNumber: number) {
    // Amazon has used two different item-i-d values for this menu item across
    // different books/sessions: the older "pop_over_menu_go_to_page" and a
    // newer "pop_over_menu_go_to_location" -- confirmed live (2026-09-02) that
    // a session can still serve the old id despite other sessions using the
    // new one, so match either rather than assuming one has fully replaced
    // the other.
    const goToPageItem = page.locator(
      'ion-item[item-i-d="pop_over_menu_go_to_location"], ion-item[item-i-d="pop_over_menu_go_to_page"]'
    )

    await page.locator('#reader-header').hover({ force: true })
    await delay(200)

    const readerMenuButton = page.locator(
      'ion-button[aria-label="Reader menu"]'
    )
    const readerMenuButtonCount = await readerMenuButton.count()
    console.log(
      `DEBUG goToPage: ion-button[aria-label="Reader menu"] count = ${readerMenuButtonCount}`
    )
    await readerMenuButton.click()
    await delay(300)
    const openItemIds = await page
      .locator('ion-item[item-i-d]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('item-i-d')))
    console.log(
      `DEBUG goToPage: visible ion-item[item-i-d] after menu click = ${JSON.stringify(openItemIds)}`
    )

    // DEBUG: the menu can take longer than the previous fixed 500ms delay to
    // finish opening, causing the next click to time out. Wait explicitly
    // for the item, retrying the menu button click once if it never shows.
    try {
      await goToPageItem.waitFor({ timeout: 5000 })
    } catch {
      await page.locator('ion-button[aria-label="Reader menu"]').click()
      try {
        await goToPageItem.waitFor({ timeout: 10_000 })
      } catch (err) {
        const debugPath = path.join(
          outDir,
          `debug-goToPage-menu-${Date.now()}.png`
        )
        await page.screenshot({ path: debugPath, fullPage: false })
        console.error(
          `goToPage: menu item never appeared after retry. Screenshot saved to ${debugPath}`
        )
        throw err
      }
    }

    await goToPageItem.click()
    // Same old/new naming split as the menu item above: the modal's input
    // placeholder is "location" under the newer naming, "page number" under
    // the older one still served in some sessions -- match either.
    await page
      .locator(
        'ion-modal input[placeholder="location"], ion-modal input[placeholder="page number"]'
      )
      .fill(`${pageNumber}`)
    // await page.locator('ion-modal button', { hasText: 'Go' }).click()
    await page
      .locator('ion-modal ion-button[item-i-d="go-to-modal-go-button"]')
      .click()
    await delay(500)
  }

  async function getPageNav() {
    const footerText = await page
      .locator('ion-footer ion-title')
      .first()
      .textContent()
    return parsePageNav(footerText)
  }

  async function ensureFixedHeaderUI() {
    // DEBUG: this locator had no timeout, so a missing/delayed .top-chrome
    // element would hang here forever with zero output.
    await page
      .locator('.top-chrome')
      .waitFor({ timeout: 15_000 })
      .catch(async (err) => {
        const debugPath = path.join(
          outDir,
          `debug-ensureFixedHeaderUI-${Date.now()}.png`
        )
        await page
          .screenshot({ path: debugPath, fullPage: false })
          .catch(() => {})
        console.error(
          `ensureFixedHeaderUI: .top-chrome never appeared. url=${page.url()} screenshot=${debugPath}`
        )
        throw err
      })
    await page.locator('.top-chrome').evaluate((el) => {
      el.style.transition = 'none'
      el.style.transform = 'none'
    })
  }

  async function dismissPossibleAlert() {
    const $alertNo = page.locator('ion-alert button', { hasText: 'No' })
    if (await $alertNo.isVisible()) {
      await $alertNo.click()
    }
  }

  async function writeResultMetadata() {
    return fs.writeFile(
      metadataPath,
      JSON.stringify(normalizeBookMetadata(result), null, 2)
    )
  }

  function getTocItems(
    rawTocItem: AmazonRenderTocItem,
    { depth = 0 }: { depth?: number } = {}
  ): TocItem[] {
    const positionId = rawTocItem.tocPositionId
    const page = getPageForPosition(positionId)

    const tocItem: TocItem = {
      label: rawTocItem.label,
      positionId,
      page,
      depth
    }

    const tocItems: TocItem[] = [tocItem]

    if (rawTocItem.entries) {
      for (const rawTocItemEntry of rawTocItem.entries) {
        tocItems.push(...getTocItems(rawTocItemEntry, { depth: depth + 1 }))
      }
    }

    return tocItems
  }

  function getPageForPosition(position: number): number {
    if (!result.locationMap) return -1

    let resultPage = 1

    // TODO: this is O(n) but we can do better
    for (const { startPosition, page } of result.locationMap.navigationUnit) {
      if (startPosition > position) break

      // Front-matter units have no parsed page number; keep the last real one.
      if (page !== undefined) {
        resultPage = page
      }
    }

    return resultPage
  }

  await dismissPossibleAlert()
  await ensureFixedHeaderUI()
  await updateSettings()

  console.log('Waiting for book reader to load...')
  await page
    .waitForSelector(krRendererMainImageSelector, { timeout: 60_000 })
    .catch(() => {
      console.warn(
        'Main reader content may not have loaded, continuing anyway...'
      )
    })

  // Record the initial page navigation so we can reset back to it later
  const initialPageNav = await getPageNav()

  // At this point, we should have recorded all the base book metadata from the
  // initial network requests.
  console.warn('DEBUG captured metadata', {
    info: !!result.info,
    meta: !!result.meta,
    toc: result.toc?.length ?? 0,
    locationMap: !!result.locationMap
  })

  // `result.info` comes from /service/mobile/reader/startReading, which the
  // reader only issues the first time a book is opened in a given browser
  // profile -- on any subsequent run against the same persistent session it
  // never fires, and this assert would fail. Nothing actually reads
  // `result.info` (it is written here, serialized into metadata.json, and
  // never consumed by this script, transcribe-book-content, or
  // export-book-markdown), so a warning is sufficient.
  if (!result.info) {
    console.warn(
      'book info not captured (startReading not observed on this session) -- continuing, nothing consumes it'
    )
  }
  // `result.meta` comes from YJmetadata.jsonp, which -- like startReading --
  // this deep-link flow (page.goto directly to the reader URL) never issues
  // on repeat runs against the same persistent session (only renderer/render
  // calls fire, which is where toc/locationMap come from). Unlike
  // `result.info`, title/authorList ARE consumed downstream by the export
  // scripts, so fall back to placeholder values instead of asserting.
  if (!result.meta) {
    console.warn(
      'book meta not captured (YJmetadata.jsonp not observed on this session) -- falling back to placeholder title/authors'
    )
    result.meta = { title: asin, authorList: [] } as any
  }
  // Title still missing or just the ASIN: ask for it instead of shipping a
  // placeholder into the transcribe workflow ("Untitled Book").
  const meta = result.meta!
  if (!meta.title || meta.title === asin) {
    const title = await input({
      message: `Book title for ${asin}?`
    })
    const authors = await input({
      message: 'Author(s), comma-separated?'
    })
    meta.title = title.trim() || asin
    meta.authorList = authors
      .split(',')
      .map((a) => a.trim())
      .filter(Boolean)
  }
  assert(result.toc?.length, 'expected book toc to be initialized')
  assert(result.locationMap, 'expected book location map to be initialized')

  result.nav.totalNumPages = result.locationMap.navigationUnit.reduce(
    (acc, navUnit) => {
      return Math.max(acc, navUnit.page ?? -1)
    },
    -1
  )
  assert(result.nav.totalNumPages > 0, 'parsed book nav has no pages')

  const parsedToc = parseTocItems(result.toc, {
    totalNumPages: result.nav.totalNumPages
  })

  // `meta.startPosition` (from YJmetadata.jsonp) marks where the book's
  // real content begins, skipping the cover/title/copyright front matter.
  // When meta wasn't captured this session, those front-matter "pages" use
  // "Location X of Y" nav text instead of "Page X of Y", so navigating to
  // page 1 there breaks the page-nav parser immediately. Fall back to the
  // TOC's first page with a real page number, which marks the same spot.
  result.nav.startContentPosition =
    result.meta?.startPosition ??
    parsedToc.firstContentPageTocItem.positionId ??
    result.nav.startPosition
  result.nav.startContentPage =
    parsedToc.firstContentPageTocItem.page ??
    getPageForPosition(result.nav.startContentPosition)

  result.nav.endContentPage =
    parsedToc.firstPostContentPageTocItem?.page ?? result.nav.totalNumPages
  result.nav.endContentPosition =
    parsedToc.firstPostContentPageTocItem?.positionId ?? result.nav.endPosition

  result.nav.totalNumContentPages = Math.min(
    parsedToc.firstPostContentPageTocItem?.page ?? result.nav.totalNumPages,
    result.nav.totalNumPages
  )
  assert(result.nav.totalNumContentPages > 0, 'No content pages found')
  const pageNumberPaddingAmount = `${result.nav.totalNumContentPages * 2}`
    .length
  await writeResultMetadata()

  // Clicks the next-page chevron and waits for the rendered image to change,
  // retrying up to 30 times. Returns false if navigation never took.
  // Chevron click only (matches upstream). A turn is done when the page image
  // src changes from the one just captured.
  async function clickNextPage(currentSrc: string, debugContext: unknown) {
    let retries = 0

    do {
      // This delay seems to help speed up the navigation process, possibly due
      // to the navigation chevron needing time to settle.
      await delay(100)

      let navigationTimeout = 10_000
      try {
        await page
          .locator('.kr-chevron-container-right')
          .click({ timeout: 5000 })
      } catch (err: any) {
        console.warn(
          'unable to click next page button',
          err.message,
          debugContext
        )
        navigationTimeout = 1000
      }

      const navigatedToNextPage = await pRace<boolean | undefined>((signal) => [
        (async () => {
          while (!signal.aborted) {
            const newSrc = await page
              .locator(krRendererMainImageSelector)
              .getAttribute('src')

            if (newSrc && newSrc !== currentSrc) {
              // Successfully navigated to the next page
              return true
            }

            await delay(10)
          }

          return false
        })(),

        delay(navigationTimeout, { signal })
      ])

      if (navigatedToNextPage) {
        return true
      }

      if (++retries >= 30) {
        console.warn(
          'unable to navigate to next page; breaking...',
          debugContext
        )
        return false
      }
    } while (true)
  }

  // Navigate to the first content page of the book
  await goToPage(result.nav.startContentPage)

  // The TOC's page numbering can include front-matter "pages" (cover, praise,
  // title, copyright, contents) that render with "Location X of Y" nav text
  // instead of "Page X of Y" -- getPageNav() returns no `page` for those.
  // Click forward through them until we reach the first real numbered page.
  // Books vary a lot in how much front matter they carry (B0036S4BT4 has ~32
  // such pages), and giving up too early leaves the capture loop with no page
  // number at all, which exits it immediately with nothing captured.
  let frontMatterSkips = 0
  while ((await getPageNav())?.page === undefined) {
    if (++frontMatterSkips > 60) {
      console.warn(
        'unable to skip past front matter to a numbered page; falling back to location-based capture...'
      )
      break
    }

    const src = await page
      .locator(krRendererMainImageSelector)
      .getAttribute('src')
    await clickNextPage(src ?? '', { frontMatterSkips })
  }

  // Books with no print edition mapped into the reader never render "Page X of
  // Y" anywhere, only "Location X of Y". Capture those by location instead of
  // bailing out with zero pages.
  const navAfterFrontMatter = await getPageNav()
  const useLocationNav =
    navAfterFrontMatter?.page === undefined &&
    navAfterFrontMatter?.location !== undefined

  if (useLocationNav) {
    // Locations don't line up with the TOC's page numbering, so there is no
    // meaningful content page to seek to -- capture the whole book instead.
    console.warn(
      'book exposes locations rather than page numbers; capturing by location from the start of the book...'
    )
    await goToPage(1)
  }

  // Location mode runs until the reader stops advancing, so bound it in case
  // the book keeps serving pages past its end.
  const maxLocationPages = result.nav.totalNumPages * 2

  let done = false
  console.warn(
    useLocationNav
      ? `\nreading up to ${result.nav.totalNumPages} pages by location...\n`
      : `\nreading ${result.nav.totalNumContentPages} content pages out of ${result.nav.totalNumPages} total pages...\n`
  )

  // Loop through each page of the book
  do {
    const pageNav = await getPageNav()
    const navValue = useLocationNav ? pageNav?.location : pageNav?.page

    if (navValue === undefined) {
      break
    }

    if (useLocationNav) {
      if (result.pages.length >= maxLocationPages) {
        console.warn('hit the location-mode capture cap; stopping...')
        break
      }
    } else if (navValue > result.nav.totalNumContentPages) {
      break
    }

    const index = result.pages.length
    // Locations are not page numbers, so label captures by capture order in
    // location mode -- downstream transcribe/export order by this field.
    const pageLabel = useLocationNav ? index + 1 : navValue

    const src = (await page
      .locator(krRendererMainImageSelector)
      .getAttribute('src'))!

    let renderedPageImageBuffer: Buffer | undefined

    if (renderMethod === 'blob') {
      const blob = await pRace<{ type: string; base64: string } | undefined>(
        (signal) => [
          (async () => {
            while (!signal.aborted) {
              const blob = capturedBlobs.get(src)

              if (blob) {
                capturedBlobs.delete(src)
                return blob
              }

              await delay(1)
            }
          })(),

          delay(10_000, { signal })
        ]
      )

      assert(
        blob,
        `no blob found for src: ${src} (index ${index}; page ${pageLabel})`
      )

      const rawRenderedImage = Buffer.from(blob.base64, 'base64')
      const c = sharp(rawRenderedImage)
      const m = await c.metadata()
      renderedPageImageBuffer = await c
        .resize({
          width: Math.floor(m.width / deviceScaleFactor),
          height: Math.floor(m.height / deviceScaleFactor)
        })
        .png({ quality: 90 })
        .toBuffer()
    } else {
      renderedPageImageBuffer = await page
        .locator(krRendererMainImageSelector)
        .screenshot({ type: 'png', scale: 'css' })
    }

    assert(
      renderedPageImageBuffer,
      `no buffer found for src: ${src} (index ${index}; page ${pageLabel})`
    )

    const screenshotPath = path.join(
      pageScreenshotsDir,
      `${index}`.padStart(pageNumberPaddingAmount, '0') +
        '-' +
        `${pageLabel}`.padStart(pageNumberPaddingAmount, '0') +
        '.png'
    )

    await fs.writeFile(screenshotPath, renderedPageImageBuffer)
    const pageChunk = {
      index,
      page: pageLabel,
      screenshot: screenshotPath
    }
    result.pages.push(pageChunk)
    console.warn(pageChunk)
    await writeResultMetadata()

    if (!useLocationNav && navValue >= result.nav.totalNumContentPages) {
      // Last content page -- there's no next-page chevron to click, so
      // don't bother retrying (previously this spun for 30 retries * up to
      // 5s each, repeatedly stealing OS focus via bringToFront()).
      done = true
    } else if (!(await clickNextPage(src, pageNav))) {
      done = true
    }
  } while (!done)

  await writeResultMetadata()
  console.log()
  console.log(metadataPath)

  if (initialPageNav?.page !== undefined) {
    console.warn(`resetting back to initial page ${initialPageNav.page}...`)
    // Reset back to the initial page
    await goToPage(initialPageNav.page)
  }

  await context.close()
  await context.browser()?.close()
}

await main()
