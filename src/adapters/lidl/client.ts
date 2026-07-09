import { httpJson } from '../../util/http.js';
import type { SwissLanguage } from '../../services/language.js';

const UA = 'LidlSocialInternacional/16.47.15 (com.lidl.eci.lidl.plus; build:1445; iOS 26.3.1) Alamofire/5.10.2';

// Accept-Language is injected per request (see lidlFetch): the digital-leaflet
// API localizes its campaigns by that header.
const HEADERS: Record<string, string> = {
  'User-Agent': UA,
  'Brand': 'Apple',
  'App': 'com.lidl.eci.lidl.plus',
  'Operating-System': 'iOS',
  'App-Version': '16.47.15',
  'Accept': '*/*',
};

export async function lidlFetch(
  host: string,
  path: string,
  params?: Record<string, string>,
  noCache = false,
  language: SwissLanguage = 'de',
): Promise<any> {
  let urlStr = `https://${host}${path}`;
  if (params && Object.keys(params).length > 0) {
    urlStr += '?' + new URLSearchParams(params).toString();
  }
  return httpJson(urlStr, {
    // Language is part of the cache key so a French request can't be served a
    // cached German leaflet. The digital-leaflet API keys off Accept-Language
    // with a BARE ISO code ('fr'/'it'/'de'): 'fr-CH'/'fr_CH' silently fall back
    // to German — a subtlety SwissLanguage already gives us for free.
    cacheKey: noCache ? undefined : `lidl:${language}:${urlStr}`,
    init: { headers: { ...HEADERS, 'Accept-Language': language } },
  });
}

// The public web storefront exposes a JSON product-search API distinct from the
// lidlplus.com leaflet API used above. It carries the full catalogue (not just
// the weekly flyer) and is localized by the `locale` query param — de_CH / fr_CH
// / it_CH. Two quirks, both verified against the live endpoint:
//   - `Accept: application/json` alone returns 406; it needs the browser's
//     `application/json, text/plain, */*`.
//   - The HTML storefront page (/{locale}/) can 404 on a cold SSR/edge cache,
//     but this JSON search API answered 200 for all three locales in testing —
//     so a 404 here is treated as a genuine error, not a transient to swallow.
const WEB_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36';

export type LidlLocale = 'de_CH' | 'fr_CH' | 'it_CH';

// Lidl CH ships three storefront locales. Map the request language onto them;
// anything without a Swiss locale (notably 'en') falls back to German, the
// canton-agnostic default the site itself serves when no locale is negotiated.
export function localeForLanguage(language?: 'de' | 'fr' | 'it' | 'en'): LidlLocale {
  return language === 'fr' ? 'fr_CH' : language === 'it' ? 'it_CH' : 'de_CH';
}

export async function lidlSearchFetch(locale: LidlLocale, query: string): Promise<any> {
  const url =
    'https://www.lidl.ch/q/api/search?' +
    new URLSearchParams({
      assortment: 'CH',
      locale,
      version: 'v2.0.0',
      q: query,
      sort: 'relevancy',
    }).toString();
  return httpJson(url, {
    // Locale is part of the cache key so a French request can't be served a
    // cached German response.
    cacheKey: `lidl:search:${locale}:${query.toLowerCase()}`,
    init: {
      headers: {
        'User-Agent': WEB_UA,
        Accept: 'application/json, text/plain, */*',
        'Accept-Language': locale.replace('_', '-'),
      },
    },
  });
}

// The product-detail page uses the hyphen locale form (fr-CH), unlike the search
// API's underscore form (fr_CH).
export type LidlPageLocale = 'de-CH' | 'fr-CH' | 'it-CH';

export function pageLocaleForLanguage(language?: 'de' | 'fr' | 'it' | 'en'): LidlPageLocale {
  return localeForLanguage(language).replace('_', '-') as LidlPageLocale;
}

/**
 * Fetch a product-detail page as HTML. Localized product detail has no clean JSON
 * API (it is server-rendered), but `/p/{locale}/x/p{id}` resolves by item id
 * alone — the slug segment is ignored and the server redirects to the canonical
 * localized URL — so the caller only needs the id search_products already
 * returns. The machine-readable slice is the schema.org ld+json Product block;
 * the caller extracts it. Throws `HTTP <status>` on a non-2xx so the adapter can
 * map 404 → not-found.
 */
export async function lidlProductPageFetch(
  locale: LidlPageLocale,
  id: string,
  retries = 3,
  backoffMs = 250,
): Promise<string> {
  const url = `https://www.lidl.ch/p/${locale}/x/p${encodeURIComponent(id)}`;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': WEB_UA, Accept: 'text/html,application/xhtml+xml' },
        redirect: 'follow',
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (e) {
      lastErr = e;
      const msg = e instanceof Error ? e.message : String(e);
      if (/HTTP 4\d\d/.test(msg)) throw e; // permanent client error (incl. 404) — don't retry
      if (attempt < retries) await new Promise((r) => setTimeout(r, backoffMs * 2 ** attempt));
    }
  }
  throw lastErr;
}
