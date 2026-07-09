import { httpJson } from '../../util/http.js';

const BASE = 'https://www.aligro.ch';
// Aligro's SSR needs a desktop UA to return the fully rendered page (and its
// embedded data island) rather than a stub.
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36';

// Aligro (Groupe Demaurex cash & carry) runs a Vue SSR frontend with NO clean
// product REST API. Search results are server-rendered into an HTML-entity-
// encoded JSON island carried by an <articles-pagination pagination="..."> tag.
// We fetch the search HTML and extract that island. Only /api/markets/ is a
// real JSON endpoint.
const ISLAND_RX = /<articles-pagination\b[^>]*\spagination="([^"]*)"/;
// The product-detail page carries a single article under a <product-detail
// data="..."> tag, HTML-entity-encoded like the search island.
const DETAIL_ISLAND_RX = /<product-detail\b[^>]*\sdata="([^"]*)"/;

function decodeEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

async function fetchText(
  url: string,
  acceptLanguage: string,
  retries = 3,
  backoffMs = 250,
): Promise<{ text: string; finalUrl: string }> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': acceptLanguage },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return { text: await res.text(), finalUrl: res.url };
    } catch (e) {
      lastErr = e;
      const msg = e instanceof Error ? e.message : String(e);
      if (/HTTP 4\d\d/.test(msg)) throw e; // permanent client error — don't retry
      if (attempt < retries) await new Promise((r) => setTimeout(r, backoffMs * 2 ** attempt));
    }
  }
  throw lastErr;
}

export interface AligroSearchOpts {
  /** Fetch NEXT week's promotions instead of the current week (Aligro-only). */
  nextWeek?: boolean;
  /** 1-based page number. Aligro serves 48 items per page. */
  page?: number;
  /**
   * Content language. Aligro serves French (the default `/recherche` path) and
   * German (`/de/suche`). Any other value — including Italian, which Aligro does
   * not offer — falls back to French.
   */
  language?: 'de' | 'fr' | 'it' | 'en';
}

/**
 * Aligro localizes search by URL PATH, not a query param: French lives at the
 * root `/recherche`, German at `/de/suche` (same `q` / `nextWeek` / `page`
 * params). The German path additionally REQUIRES an `Accept-Language: de` header
 * — without it the server language-redirects to `/actions` and drops the query.
 * Italian is not offered (the `/it/…` search paths 404), so it maps to French.
 * Kept as a pure function so the routing can be unit-tested without the network.
 */
export function buildAligroSearchRequest(
  query: string,
  opts: AligroSearchOpts = {},
): { url: string; acceptLanguage: string } {
  const german = opts.language === 'de';
  const url = new URL(BASE + (german ? '/de/suche' : '/recherche'));
  url.searchParams.set('q', query);
  if (opts.nextWeek) url.searchParams.set('nextWeek', 'true');
  if (opts.page && opts.page > 1) url.searchParams.set('page', String(opts.page));
  return { url: url.toString(), acceptLanguage: german ? 'de-CH,de;q=0.9' : 'fr-CH,fr;q=0.9' };
}

/**
 * Fetch one page of Aligro search results and return the decoded pagination
 * container: { current_page_number, items_per_page, total_items, items[] }.
 * Throws on network/HTTP errors and when the data island is missing, so the
 * adapter can surface schema_mismatch / unavailable.
 */
export async function aligroSearchRaw(query: string, opts: AligroSearchOpts = {}): Promise<unknown> {
  const { url, acceptLanguage } = buildAligroSearchRequest(query, opts);
  const { text: html, finalUrl } = await fetchText(url, acceptLanguage);

  // German search must stay on `/de/suche`. If the server language-redirected
  // anyway (e.g. header ignored), finalUrl lands on `/actions` and the island
  // holds the whole promo catalogue rather than our query — fail loudly instead
  // of silently returning thousands of irrelevant items.
  if (opts.language === 'de' && !finalUrl.includes('/de/suche')) {
    throw new Error(`language_redirect: Aligro dropped the German search path (landed on ${finalUrl})`);
  }

  const m = ISLAND_RX.exec(html);
  if (!m) throw new Error('island_not_found: <articles-pagination> data island missing');
  return JSON.parse(decodeEntities(m[1]));
}

/**
 * Aligro localizes the product-detail page by URL PATH too, mirroring search:
 * French at `/produits/{sku}/{slug}`, German at `/de/produkte/{sku}/{slug}`. The
 * slug is cosmetic — the server resolves by sku alone and 302-redirects to the
 * canonical localized slug — so a placeholder ('x') is enough, which is all the
 * caller has (search only returns the sku). German additionally needs the
 * `Accept-Language: de` header. Italian is not offered → French. Pure function
 * so the routing is unit-testable without the network.
 */
export function buildAligroProductRequest(
  sku: string,
  language?: 'de' | 'fr' | 'it' | 'en',
): { url: string; acceptLanguage: string } {
  const german = language === 'de';
  const segment = german ? '/de/produkte/' : '/produits/';
  const url = BASE + segment + encodeURIComponent(sku) + '/x';
  return { url, acceptLanguage: german ? 'de-CH,de;q=0.9' : 'fr-CH,fr;q=0.9' };
}

/**
 * Fetch an Aligro product-detail page and return the decoded <product-detail
 * data="..."> island (one raw article), or null when the sku has no detail page
 * (a genuine 404). Throws on other network/HTTP errors; for German, if the
 * server dropped the localized path (so a German request never silently gets a
 * French payload); and `island_not_found` when a 200 page carries no island —
 * that can't be a real "not found" (those 404), so it signals an anti-bot wall
 * or a renamed tag and must surface as schema_mismatch, not a silent null that
 * would make every getProduct return nothing without a trace.
 */
export async function aligroProductRaw(
  sku: string,
  language?: 'de' | 'fr' | 'it' | 'en',
): Promise<unknown | null> {
  const { url, acceptLanguage } = buildAligroProductRequest(sku, language);
  let html: string;
  let finalUrl: string;
  try {
    ({ text: html, finalUrl } = await fetchText(url, acceptLanguage));
  } catch (e) {
    if (e instanceof Error && /HTTP 404/.test(e.message)) return null;
    throw e;
  }
  if (language === 'de' && !finalUrl.includes('/de/produkte')) {
    throw new Error(`language_redirect: Aligro dropped the German product path (landed on ${finalUrl})`);
  }
  const m = DETAIL_ISLAND_RX.exec(html);
  if (!m) throw new Error('island_not_found: <product-detail> data island missing');
  return JSON.parse(decodeEntities(m[1]));
}

/** Aligro markets (physical cash & carry locations). Real JSON API. */
export async function aligroMarkets(): Promise<unknown> {
  return httpJson(BASE + '/api/markets/', {
    cacheKey: 'aligro:markets',
    cacheMaxAgeMs: 24 * 60 * 60 * 1000,
    init: { headers: { 'User-Agent': UA, Accept: 'application/json' } },
  });
}
