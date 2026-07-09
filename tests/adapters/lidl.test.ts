import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  parseSize, normalizeStore, normalizePromotion,
  parseKeyfacts, normalizeSearchProduct, extractLdJsonProduct, normalizeLdJsonProduct,
} from '../../src/adapters/lidl/normalize.js';
import { localeForLanguage, pageLocaleForLanguage } from '../../src/adapters/lidl/client.js';
// Mock only the HTTP layer for the getPromotions path (which goes through
// lidlFetch → httpJson) so we can assert the localized request the adapter
// builds. getProduct uses raw fetch (stubbed per-test below) and is unaffected.
vi.mock('../../src/util/http.js', async (importActual) => ({
  ...(await importActual<typeof import('../../src/util/http.js')>()),
  httpJson: vi.fn(),
}));
import { LidlAdapter } from '../../src/adapters/lidl/index.js';
import { httpJson } from '../../src/util/http.js';
import {
  LidlProductSchema, LidlCampaignSchema, LidlCampaignGroupsSchema, LidlSearchResponseSchema,
} from '../../src/adapters/lidl/schemas.js';

describe('lidl parseSize', () => {
  it('handles 1L', () => expect(parseSize('1L')).toEqual({ value: 1, unit: 'l' }));
  it('handles 500g', () => expect(parseSize('500g')).toEqual({ value: 500, unit: 'g' }));
  it('handles 1.5kg', () => expect(parseSize('1.5kg')).toEqual({ value: 1.5, unit: 'kg' }));
  it('handles 25cl', () => expect(parseSize('25cl')).toEqual({ value: 250, unit: 'ml' }));
  it('handles 6er', () => expect(parseSize('6er')).toEqual({ value: 6, unit: 'piece' }));
  it('returns undefined for no match', () => expect(parseSize('keine Angabe')).toBeUndefined());
  it('returns undefined for undefined input', () => expect(parseSize(undefined)).toBeUndefined());
});

describe('lidl normalizeStore', () => {
  it('maps v2/CH store fields correctly', () => {
    const raw = {
      storeKey: 'CH0149',
      name: 'Wettingen (Fil.Nr. 0149)',
      address: 'Schwimmbadstrasse 29',
      postalCode: '5430',
      locality: 'Wettingen',
      location: { latitude: 47.46167, longitude: 8.31073 },
    };
    const s = normalizeStore(raw);
    expect(s.chain).toBe('lidl');
    expect(s.id).toBe('CH0149');
    expect(s.name).toBe('Wettingen (Fil.Nr. 0149)');
    expect(s.address.street).toBe('Schwimmbadstrasse 29');
    expect(s.address.zip).toBe('5430');
    expect(s.address.city).toBe('Wettingen');
    expect(s.location.lat).toBeCloseTo(47.46167);
    expect(s.location.lng).toBeCloseTo(8.31073);
  });
});

describe('lidl normalizePromotion', () => {
  it('maps mainPrice to promotion price', () => {
    const raw = {
      id: 'p1',
      title: 'Rotwein',
      mainPrice: { price: 4.99, oldPrice: 6.5 },
    };
    const promo = normalizePromotion(raw);
    expect(promo.chain).toBe('lidl');
    expect(promo.productId).toBe('p1');
    expect(promo.productName).toBe('Rotwein');
    expect(promo.price?.current).toBeCloseTo(4.99);
    expect(promo.price?.regular).toBeCloseTo(6.5);
    expect(promo.price?.currency).toBe('CHF');
  });

  it('populates productName for typical promo input', () => {
    const raw = {
      id: '10091030_10050172',
      title: 'Schweizer Rohschinken',
      subtitle: '150g',
      mainPrice: { price: 3.49, oldPrice: 4.99 },
    };
    const promo = normalizePromotion(raw as any);
    expect(promo.productName).toBe('Schweizer Rohschinken');
    expect(promo.productName.trim()).not.toBe('');
    expect(promo.price?.current).toBeCloseTo(3.49);
    expect(promo.price?.regular).toBeCloseTo(4.99);
  });

  it('falls back through name fields when title absent', () => {
    const raw = { id: 'x', mainPrice: { price: 1.0 } };
    const promo = normalizePromotion(raw as any);
    expect(promo.productName).toBe('');
    expect(promo.chain).toBe('lidl');
  });
});

describe('lidl schemas (zod validation)', () => {
  it('LidlProductSchema accepts a minimal valid product', () => {
    const result = LidlProductSchema.safeParse({ id: '1', title: 'Milch', mainPrice: { price: 1.5 } });
    expect(result.success).toBe(true);
  });

  it('LidlProductSchema passes through unknown fields', () => {
    const result = LidlProductSchema.safeParse({ id: '1', unknownField: 'extra' });
    expect(result.success).toBe(true);
    if (result.success) expect((result.data as any).unknownField).toBe('extra');
  });

  it('LidlCampaignSchema accepts a campaign with products', () => {
    const result = LidlCampaignSchema.safeParse({
      id: '10091030',
      title: 'Dauerhaft günstiger',
      products: [{ id: 'p1', title: 'Milch', mainPrice: { price: 1.5 } }],
    });
    expect(result.success).toBe(true);
  });

  it('LidlCampaignGroupsSchema validates the campaignGroups fixture', () => {
    let raw: any;
    try { raw = JSON.parse(readFileSync('tests/fixtures/lidl/campaignGroups.json', 'utf8')); }
    catch { return; }
    if (!raw) return;
    const result = LidlCampaignGroupsSchema.safeParse(raw);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(Array.isArray(result.data.groups)).toBe(true);
    }
  });
});

describe('lidl localeForLanguage', () => {
  it('maps fr -> fr_CH', () => expect(localeForLanguage('fr')).toBe('fr_CH'));
  it('maps it -> it_CH', () => expect(localeForLanguage('it')).toBe('it_CH'));
  it('maps de -> de_CH', () => expect(localeForLanguage('de')).toBe('de_CH'));
  it('falls back en -> de_CH (no Swiss English locale)', () => expect(localeForLanguage('en')).toBe('de_CH'));
  it('falls back undefined -> de_CH', () => expect(localeForLanguage(undefined)).toBe('de_CH'));
});

describe('lidl pageLocaleForLanguage (hyphen form for the product page)', () => {
  it('maps to the hyphenated locale', () => {
    expect(pageLocaleForLanguage('fr')).toBe('fr-CH');
    expect(pageLocaleForLanguage('it')).toBe('it-CH');
    expect(pageLocaleForLanguage('de')).toBe('de-CH');
    expect(pageLocaleForLanguage('en')).toBe('de-CH');
    expect(pageLocaleForLanguage(undefined)).toBe('de-CH');
  });
});

describe('lidl extractLdJsonProduct', () => {
  const wrap = (json: string) => `<html><head><script type="application/ld+json">${json}</script></head></html>`;

  it('pulls the Product block out of a page', () => {
    const html = wrap(JSON.stringify({ '@type': 'Product', name: 'X', sku: '1' }));
    expect(extractLdJsonProduct(html)?.name).toBe('X');
  });

  it('finds the Product among several ld+json blocks (array or Organization)', () => {
    const html =
      `<script type="application/ld+json">${JSON.stringify({ '@type': 'Organization', name: 'Lidl' })}</script>` +
      `<script type="application/ld+json">${JSON.stringify([{ '@type': 'BreadcrumbList' }, { '@type': 'Product', name: 'Y', sku: '2' }])}</script>`;
    expect(extractLdJsonProduct(html)?.sku).toBe('2');
  });

  it('skips a malformed block without throwing and returns null when no Product', () => {
    const html = `<script type="application/ld+json">{ not json </script>` +
      `<script type="application/ld+json">${JSON.stringify({ '@type': 'Organization' })}</script>`;
    expect(extractLdJsonProduct(html)).toBeNull();
  });
});

describe('lidl normalizeLdJsonProduct', () => {
  const ld = {
    '@type': 'Product',
    name: 'Viande hachée de bœuf allégée, pack de 2 XXL',
    sku: '10055483',
    brand: { name: 'QUALITÉ SUISSE' },
    description: '<ul> <li>Origine: Suisse</li> <li>2 x 400 g</li> <li>100 g = 1.87</li> </ul>',
    image: ['https://img.example/x.png'],
    offers: [{ price: 14.99, priceCurrency: 'CHF', availability: 'https://schema.org/InStoreOnly', url: 'https://www.lidl.ch/p/fr-CH/x/p10055483' }],
    url: 'https://www.lidl.ch/p/fr-CH/x/p10055483',
  };

  it('maps the ld+json Product to a NormalizedProduct, keyfacts included', () => {
    const p = normalizeLdJsonProduct(ld as any);
    expect(p.chain).toBe('lidl');
    expect(p.id).toBe('10055483'); // sku == the storefront item id search returns
    expect(p.name).toContain('Viande hachée');
    expect(p.brand).toBe('QUALITÉ SUISSE');
    expect(p.price).toEqual({ current: 14.99, currency: 'CHF' });
    expect(p.size).toEqual({ value: 800, unit: 'g' });
    expect(p.unitPrice).toEqual({ value: 18.7, per: 'kg' });
    expect(p.availability).toBe('store-only');
    expect(p.imageUrl).toBe('https://img.example/x.png');
    expect(p.productUrl).toContain('/p/fr-CH/');
  });

  it('accepts a single offer object (not just an array) and a string brand', () => {
    const p = normalizeLdJsonProduct({ '@type': 'Product', name: 'Milch', sku: '9', brand: 'LIDL', offers: { price: 1.5, priceCurrency: 'CHF' } } as any);
    expect(p.brand).toBe('LIDL');
    expect(p.price.current).toBeCloseTo(1.5);
  });

  it('never maps a generic InStock to both (Lidl CH has no online shop)', () => {
    const p = normalizeLdJsonProduct({ '@type': 'Product', name: 'X', sku: '5', offers: { price: 2, availability: 'https://schema.org/InStock' } } as any);
    expect(p.availability).toBe('store-only');
  });

  it('maps an explicit OnlineOnly token to online', () => {
    const p = normalizeLdJsonProduct({ '@type': 'Product', name: 'X', sku: '6', offers: { price: 2, availability: 'OnlineOnly' } } as any);
    expect(p.availability).toBe('online');
  });

  it('coerces a string price ("14.99") to a number (ld+json ships price as text)', () => {
    const p = normalizeLdJsonProduct({ '@type': 'Product', name: 'X', sku: '7', offers: { price: '14.99', priceCurrency: 'CHF' } } as any);
    expect(p.price.current).toBe(14.99);
    expect(typeof p.price.current).toBe('number');
  });

  it('falls back to 0 for a non-numeric price string rather than NaN', () => {
    const p = normalizeLdJsonProduct({ '@type': 'Product', name: 'X', sku: '8', offers: { price: 'Prix sur demande' } } as any);
    expect(p.price.current).toBe(0);
  });
});

describe('lidl parseKeyfacts', () => {
  it('fixed multipack + explicit base price -> pack total size and base unitPrice', () => {
    const html = '<ul> <li>Origine: Suisse</li> <li>2 x 400 g</li> <li>100 g = 1.87</li> </ul>';
    const r = parseKeyfacts(html, 14.99);
    expect(r.size).toEqual({ value: 800, unit: 'g' });
    expect(r.unitPrice).toEqual({ value: 18.7, per: 'kg' });
  });

  it('another fixed multipack (3 x 150 g, base 2.22)', () => {
    const html = '<ul> <li>Assaisonn&eacute;s</li> <li>Origine: Suisse</li> <li>3 x 150 g</li> <li>100 g = 2.22</li> </ul>';
    const r = parseKeyfacts(html, 9.99);
    expect(r.size).toEqual({ value: 450, unit: 'g' });
    expect(r.unitPrice).toEqual({ value: 22.2, per: 'kg' });
  });

  it('variable-weight item -> per-100 g unitPrice from current price, no misleading size', () => {
    const html = '<ul> <li>À la pièce</li> <li>Origine: Uruguay</li> <li>100 g</li> <li>Env. 800-1200 g</li> </ul>';
    const r = parseKeyfacts(html, 2.95);
    expect(r.unitPrice).toEqual({ value: 29.5, per: 'kg' });
    expect(r.size).toBeUndefined();
  });

  it('decodes HTML entities so the fr variable-weight marker survives without "env."', () => {
    // Regression guard: "&Agrave; la pi&egrave;ce" must decode to "À la pièce"
    // and still be detected as variable-weight even when no "env." line is present.
    const html = '<ul> <li>&Agrave; la pi&egrave;ce</li> <li>100 g</li> </ul>';
    const r = parseKeyfacts(html, 2.95);
    expect(r.unitPrice).toEqual({ value: 29.5, per: 'kg' });
    expect(r.size).toBeUndefined();
  });

  it('accepts a comma decimal in the base price (de/it formatting)', () => {
    const r = parseKeyfacts('<ul> <li>500 g</li> <li>100 g = 1,87</li> </ul>', 9.35);
    expect(r.unitPrice).toEqual({ value: 18.7, per: 'kg' });
    expect(r.size).toEqual({ value: 500, unit: 'g' });
  });

  it('single fixed pack, no base price -> size only (unitPrice derived later)', () => {
    const r = parseKeyfacts('<ul> <li>500 g</li> </ul>', 3.5);
    expect(r.size).toEqual({ value: 500, unit: 'g' });
    expect(r.unitPrice).toBeUndefined();
  });

  it('de variable-weight marker "ca." -> per-100 g price, no size', () => {
    const r = parseKeyfacts('<ul> <li>St&uuml;ck</li> <li>ca. 800-1200 g</li> <li>100 g</li> </ul>', 2.95);
    expect(r.unitPrice).toEqual({ value: 29.5, per: 'kg' });
    expect(r.size).toBeUndefined();
  });

  it('it variable-weight marker "al pezzo" -> per-100 g price, no size', () => {
    const r = parseKeyfacts('<ul> <li>al pezzo</li> <li>100 g</li> <li>800-1200 g</li> </ul>', 2.95);
    expect(r.unitPrice).toEqual({ value: 29.5, per: 'kg' });
    expect(r.size).toBeUndefined();
  });

  it('bare weight range with NO marker word still reads "100 g" as a basis, not a size', () => {
    // Regression guard for the F3 case: a variable-weight listing whose localized
    // marker is missing must not surface the 100 g pricing basis as the pack size.
    const r = parseKeyfacts('<ul> <li>800-1200 g</li> <li>100 g</li> </ul>', 2.95);
    expect(r.unitPrice).toEqual({ value: 29.5, per: 'kg' });
    expect(r.size).toBeUndefined();
  });

  it('returns empty object for missing/empty description', () => {
    expect(parseKeyfacts(undefined, 5)).toEqual({});
    expect(parseKeyfacts('', 5)).toEqual({});
  });
});

describe('lidl normalizeSearchProduct (promotion path)', () => {
  it('surfaces a real markdown: regular price, discount text and ISO end date', () => {
    // The fixture never exercises this branch (every item has oldPrice 0), so the
    // markdown path — regular price + unix->ISO validUntil + discountText — is
    // covered here on synthetic data.
    const validUntil = 1750000000; // fixed epoch seconds -> deterministic ISO
    const p = normalizeSearchProduct({
      itemId: 999,
      fullTitle: 'TEST Promo Item',
      brand: { name: 'TEST' },
      price: { price: 3.49, oldPrice: 4.99, discount: { discountText: '-30%' } },
      keyfacts: { description: '<ul> <li>500 g</li> <li>100 g = 0.70</li> </ul>' },
      canonicalPath: '/p/de-CH/test/p999',
      online: false,
      store: true,
      stockAvailability: { badgeInfoV2: [{ validUntil }] },
    });
    expect(p.price.regular).toBeCloseTo(4.99);
    expect(p.promotion).toBeDefined();
    expect(p.promotion?.description).toBe('-30%');
    expect(p.promotion?.endsAt).toBe(new Date(validUntil * 1000).toISOString());
    expect(p.size).toEqual({ value: 500, unit: 'g' });
    expect(p.unitPrice).toEqual({ value: 7, per: 'kg' });
  });
});

describe('lidl normalizeSearchProduct (real fixture)', () => {
  const raw = JSON.parse(readFileSync('tests/fixtures/lidl/search-boeuf.json', 'utf8'));
  const parsed = LidlSearchResponseSchema.safeParse(raw);
  const products = (parsed.success ? parsed.data.items ?? [] : [])
    .filter((it: any) => it.type === 'product' && it.gridbox?.data)
    .map((it: any) => normalizeSearchProduct(it.gridbox.data));
  const byId = (id: string) => products.find((p) => p.id === id)!;

  it('the fixture parses against LidlSearchResponseSchema', () => {
    expect(parsed.success).toBe(true);
  });

  it('normalizes every product hit (5 in the fixture)', () => {
    expect(products.length).toBe(5);
    for (const p of products) {
      expect(p.chain).toBe('lidl');
      expect(p.price.currency).toBe('CHF');
      expect(p.name.length).toBeGreaterThan(0);
    }
  });

  it('maps a fixed multipack (viande hachée 2 x 400 g)', () => {
    const p = byId('10055483');
    expect(p.name).toContain('Viande hachée');
    expect(p.brand).toBe('QUALITÉ SUISSE');
    expect(p.price.current).toBeCloseTo(14.99);
    expect(p.size).toEqual({ value: 800, unit: 'g' });
    expect(p.unitPrice).toEqual({ value: 18.7, per: 'kg' });
    expect(p.availability).toBe('store-only');
    expect(p.productUrl).toBe('https://www.lidl.ch/p/fr-CH/qualite-suisse-viande-hachee-de-boeuf-allegee-pack-de-2-xxl/p10055483');
    expect(p.imageUrl).toBeTruthy();
  });

  it('maps a variable-weight item (entrecôte) to a per-kg price with no size', () => {
    const p = byId('10055456');
    expect(p.unitPrice).toEqual({ value: 29.5, per: 'kg' });
    expect(p.size).toBeUndefined();
  });

  it('does not fabricate a promotion when there is no reference price (oldPrice 0)', () => {
    // Every fixture item is tagged "Action" but has oldPrice 0 — no real markdown.
    for (const p of products) {
      expect(p.price.regular).toBeUndefined();
      expect(p.promotion).toBeUndefined();
    }
  });
});

// The storefront method itself — the reason for the rewrite. getProduct now keys
// on the storefront item id via the product page and maps a missing page to
// not-found (ok(null)), not an error. Stub fetch (repo convention, see
// aligro.test.ts / util/http.test.ts) to drive the HTTP status without network.
function htmlResponse(html: string, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, url: 'https://www.lidl.ch/', text: async () => html } as unknown as Response;
}

describe('lidl LidlAdapter.getProduct (storefront method + fetch mapping)', () => {
  afterEach(() => vi.unstubAllGlobals());

  const page = (ld: object) =>
    `<!doctype html><html><head><script type="application/ld+json">${JSON.stringify(ld)}</script></head><body></body></html>`;

  it('returns ok(product) when the page carries a ld+json Product', async () => {
    const ld = { '@type': 'Product', name: 'Viande hachée', sku: '10055483', offers: { price: 14.99, priceCurrency: 'CHF', availability: 'https://schema.org/InStoreOnly' } };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(htmlResponse(page(ld))));
    const r = await new LidlAdapter().getProduct('10055483', 'fr');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data?.id).toBe('10055483');
      expect(r.data?.price.current).toBe(14.99);
    }
  });

  it('maps a 404 page to ok(null) (unknown id is not-found, not an error)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(htmlResponse('<html>not found</html>', 404)));
    const r = await new LidlAdapter().getProduct('does-not-exist');
    expect(r).toEqual({ ok: true, data: null });
  });

  it('returns ok(null) when the page has no ld+json Product block', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(htmlResponse('<html><body>no schema here</body></html>')));
    const r = await new LidlAdapter().getProduct('10055483');
    expect(r).toEqual({ ok: true, data: null });
  });

  it('surfaces a 5xx as an err (retries exhausted, unavailable — not a false not-found)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(htmlResponse('<html>boom</html>', 500)));
    // Squeeze the built-in backoff so the retry loop doesn't stall the test;
    // stubGlobal (not spyOn) so the shared afterEach restores it.
    vi.stubGlobal('setTimeout', ((fn: () => void) => { fn(); return 0; }) as unknown as typeof setTimeout);
    const r = await new LidlAdapter().getProduct('10055483');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('unavailable');
  });
});

describe('lidl LidlAdapter.getPromotions (localized via Accept-Language)', () => {
  const mock = vi.mocked(httpJson);

  // The leaflet API translates BOTH campaign titles and product names by the
  // Accept-Language header, so the mock returns a language-appropriate name
  // based on the header the adapter actually sent.
  const nameFor = (lang: string) =>
    lang === 'fr' ? 'Anneaux de calmar' : lang === 'it' ? 'Anelli di calamaro' : 'Tintenfischringe';
  const wire = () => {
    mock.mockReset();
    mock.mockImplementation((url: unknown, opts: any) => {
      const lang = opts?.init?.headers?.['Accept-Language'] ?? 'de';
      if (String(url).includes('campaignGroups')) {
        return Promise.resolve({ groups: [{ campaigns: [{ id: 'C1' }] }] });
      }
      return Promise.resolve({ id: 'C1', products: [{ id: 'p1', title: nameFor(lang), mainPrice: { price: 2.5, oldPrice: 3 } }] });
    });
  };

  it('sends the bare ISO language on Accept-Language and in the cache key', async () => {
    wire();
    const r = await new LidlAdapter().getPromotions({ language: 'fr' });
    expect(r.ok).toBe(true);
    // Every leaflet request went out in French (never a stray German fetch).
    for (const [, opts] of mock.mock.calls as [unknown, any][]) {
      expect(opts.init.headers['Accept-Language']).toBe('fr');
      expect(opts.cacheKey).toMatch(/^lidl:fr:/); // bare 'fr', not 'fr-CH'/'fr_CH'
    }
    if (r.ok) expect(r.data[0].productName).toBe('Anneaux de calmar');
  });

  it('defaults to the German leaflet when no language is given', async () => {
    wire();
    const r = await new LidlAdapter().getPromotions({});
    expect((mock.mock.calls[0][1] as any).init.headers['Accept-Language']).toBe('de');
    if (r.ok) expect(r.data[0].productName).toBe('Tintenfischringe');
  });

  it('caches per language: a de load is not served the fr cache, and a repeat fr load hits cache', async () => {
    wire();
    const a = new LidlAdapter();
    const fr = await a.getPromotions({ language: 'fr' });
    const afterFr = mock.mock.calls.length;
    // Different language slot → must issue its own requests, in German.
    const de = await a.getPromotions({ language: 'de' });
    expect(mock.mock.calls.length).toBeGreaterThan(afterFr);
    // Repeat fr → served from the in-memory per-language cache, no new requests.
    const beforeSecondFr = mock.mock.calls.length;
    await a.getPromotions({ language: 'fr' });
    expect(mock.mock.calls.length).toBe(beforeSecondFr);
    if (fr.ok) expect(fr.data[0].productName).toBe('Anneaux de calmar');
    if (de.ok) expect(de.data[0].productName).toBe('Tintenfischringe');
  });
});
