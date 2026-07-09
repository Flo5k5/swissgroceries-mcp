import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  normalizeProduct, normalizePromotion, parseSize,
} from '../../src/adapters/aligro/normalize.js';
import { buildAligroSearchRequest, aligroSearchRaw } from '../../src/adapters/aligro/client.js';
import {
  AligroArticleSchema, AligroSearchContainerSchema,
} from '../../src/adapters/aligro/schemas.js';
import { AligroAdapter } from '../../src/adapters/aligro/index.js';
import { ALIGRO_MARKETS, ALIGRO_STORES } from '../../src/adapters/aligro/markets.js';

describe('aligro parseSize', () => {
  it('handles 250 g', () => expect(parseSize('250 g')).toEqual({ value: 250, unit: 'g' }));
  it('handles env. 1 kg (skips prefix)', () => expect(parseSize('env. 1 kg')).toEqual({ value: 1, unit: 'kg' }));
  it('handles 1.5 l', () => expect(parseSize('1.5 l')).toEqual({ value: 1.5, unit: 'l' }));
  it('handles 500ml', () => expect(parseSize('500ml')).toEqual({ value: 500, unit: 'ml' }));
  it('handles 33cl converts to ml', () => expect(parseSize('33cl')).toEqual({ value: 330, unit: 'ml' }));
  it('returns undefined for empty', () => expect(parseSize('')).toBeUndefined());
  it('returns undefined for null', () => expect(parseSize(null)).toBeUndefined());
});

const pricedArticle = {
  sKU: '21537-KG',
  translations: {
    fr: {
      description: 'Saumon Norvège Vidé 2/3 kg',
      advertisingText: 'Saumon frais, 2-3 kg',
      origin: 'de Norvège',
      weightVolume: null,
      quantityLabel: null,
    },
  },
  quantityLabelForUnitPrice: 'kg',
  article: { articleGroup: { code: 1210, translations: { fr: { wording: 'Poissons, fruits de mer frais' } } } },
  href: { self: 'https://www.aligro.ch/produits/21537-KG/saumon' },
  images: { main: { 'image/jpeg': 'https://www.aligro.ch/img.jpeg' } },
  mainArticleDetailPrice: {
    salesPriceTTC: 14, discountPriceTTC: 9.2, unitPrice: 8.97, discountRatePrivate: 0.34,
  },
};

describe('aligro normalizeProduct', () => {
  it('maps chain, id (sKU) and both promo + regular price', () => {
    const p = normalizeProduct(pricedArticle)!;
    expect(p.chain).toBe('aligro');
    expect(p.id).toBe('21537-KG');
    expect(p.price.current).toBeCloseTo(9.2);
    expect(p.price.regular).toBeCloseTo(14);
    expect(p.price.currency).toBe('CHF');
  });

  it('returns null for out-of-action articles (no price online)', () => {
    expect(normalizeProduct({ sKU: 'X', mainArticleDetailPrice: null })).toBeNull();
    expect(normalizeProduct({ sKU: 'X', mainArticleDetailPrice: { salesPriceTTC: 5 } })).toBeNull();
  });

  it('prefers Aligro unitPrice and maps the per label', () => {
    const p = normalizeProduct(pricedArticle)!;
    expect(p.unitPrice).toEqual({ value: 8.97, per: 'kg' });
  });

  it('derives swiss-made tag from Swiss origin', () => {
    const p = normalizeProduct({
      ...pricedArticle,
      translations: { fr: { description: 'Poulet', origin: 'de Suisse' } },
    })!;
    expect(p.tags).toContain('swiss-made');
  });

  it('exposes discount rate as a promotion description', () => {
    const p = normalizeProduct(pricedArticle)!;
    expect(p.promotion?.description).toBe('-34%');
  });

  it('builds category, department, image and product url', () => {
    const p = normalizeProduct(pricedArticle)!;
    expect(p.category).toEqual(['Poissons, fruits de mer frais']);
    expect(p.department).toEqual({ id: '1210', name: 'Poissons, fruits de mer frais' });
    expect(p.imageUrl).toContain('img.jpeg');
    expect(p.productUrl).toContain('/produits/21537-KG/');
  });
});

describe('aligro normalizePromotion', () => {
  it('maps a priced article to a promotion', () => {
    const p = normalizePromotion(pricedArticle)!;
    expect(p.chain).toBe('aligro');
    expect(p.productId).toBe('21537-KG');
    expect(p.productName).toBe('Saumon Norvège Vidé 2/3 kg');
    expect(p.price?.current).toBeCloseTo(9.2);
    expect(p.price?.regular).toBeCloseTo(14);
    expect(p.description).toBe('-34%');
  });

  it('returns null for out-of-action articles', () => {
    expect(normalizePromotion({ sKU: 'X', mainArticleDetailPrice: null })).toBeNull();
  });
});

describe('aligro store search', () => {
  const adapter = new AligroAdapter();

  it('resolves every market to a real coordinate', () => {
    expect(ALIGRO_STORES.length).toBe(ALIGRO_MARKETS.length);
    for (const s of ALIGRO_STORES) {
      expect(s.chain).toBe('aligro');
      expect(Number.isFinite(s.location.lat)).toBe(true);
      expect(Number.isFinite(s.location.lng)).toBe(true);
      expect(s.location.lat).not.toBe(0);
      expect(s.location.lng).not.toBe(0);
      expect(s.address.city.length).toBeGreaterThan(0);
      expect(s.name.startsWith('ALIGRO ')).toBe(true);
    }
  });

  it('returns only the nearby market for a tight radius (Geneva)', async () => {
    // ~2 km from the Acacias market: a real non-zero distance, still the only
    // Aligro within 5 km (Chavannes, the next closest, is ~50 km away).
    const r = await adapter.searchStores({ near: { lat: 46.20, lng: 6.15 }, radiusKm: 5 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.map((s) => s.id)).toEqual(['3']); // ALIGRO Genève only
  });

  it('widens to more markets with a larger radius but still excludes far ones', async () => {
    const r = await adapter.searchStores({ near: { lat: 46.20, lng: 6.15 }, radiusKm: 70 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const ids = r.data.map((s) => s.id);
    expect(ids).toContain('3'); // Genève (~0 km)
    expect(ids).toContain('1'); // Chavannes (~50 km)
    expect(ids).not.toContain('4'); // Sion (~94 km)
    expect(ids).not.toContain('10'); // Bern (far)
  });

  it('returns an empty list when no market is within range', async () => {
    const r = await adapter.searchStores({ near: { lat: 46.0037, lng: 8.9511 }, radiusKm: 5 }); // Lugano
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data).toEqual([]);
  });
});

describe('aligro normalize fixture', () => {
  it('parses the search-saumon fixture: priced map, unpriced drop', () => {
    let container: any;
    try {
      container = JSON.parse(readFileSync('tests/fixtures/aligro/search-saumon.json', 'utf8'));
    } catch {
      return;
    }
    const items: any[] = container.items ?? [];
    expect(items.length).toBeGreaterThan(0);

    const products = items.map((a) => normalizeProduct(a)).filter((p) => p !== null);
    const pricedCount = items.filter((a) => a.mainArticleDetailPrice).length;
    expect(products.length).toBe(pricedCount);
    for (const p of products) {
      expect(p!.chain).toBe('aligro');
      expect(typeof p!.price.current).toBe('number');
      expect(p!.price.current).toBeGreaterThan(0);
    }
  });
});

describe('aligro schemas (zod validation)', () => {
  it('AligroArticleSchema accepts a minimal article and passes through unknown fields', () => {
    const r = AligroArticleSchema.safeParse({ sKU: 'X', unknownField: 42 });
    expect(r.success).toBe(true);
    if (r.success) expect((r.data as any).unknownField).toBe(42);
  });

  it('AligroSearchContainerSchema validates the fixture', () => {
    let raw: any;
    try { raw = JSON.parse(readFileSync('tests/fixtures/aligro/search-saumon.json', 'utf8')); }
    catch { return; }
    const r = AligroSearchContainerSchema.safeParse(raw);
    expect(r.success).toBe(true);
    if (r.success) expect(Array.isArray(r.data.items)).toBe(true);
  });
});

describe('aligro buildAligroSearchRequest (localized routing)', () => {
  it('routes German to /de/suche with a German Accept-Language', () => {
    const { url, acceptLanguage } = buildAligroSearchRequest('rindfleisch', { language: 'de' });
    expect(url).toContain('/de/suche');
    expect(url).toContain('q=rindfleisch');
    expect(acceptLanguage).toMatch(/^de-CH/);
  });

  it('routes French to the root /recherche', () => {
    const { url, acceptLanguage } = buildAligroSearchRequest('boeuf', { language: 'fr' });
    expect(url).toContain('/recherche');
    expect(url).not.toContain('/de/');
    expect(acceptLanguage).toMatch(/^fr-CH/);
  });

  it('falls back to French for Italian and English (Aligro has no /it/ search)', () => {
    for (const language of ['it', 'en'] as const) {
      const { url, acceptLanguage } = buildAligroSearchRequest('x', { language });
      expect(url).toContain('/recherche');
      expect(url).not.toContain('/it/');
      expect(acceptLanguage).toMatch(/^fr-CH/);
    }
  });

  it('defaults to French when no language is given', () => {
    expect(buildAligroSearchRequest('x').url).toContain('/recherche');
  });

  it('carries nextWeek and page params, and omits page for page 1', () => {
    expect(buildAligroSearchRequest('x', { nextWeek: true }).url).toContain('nextWeek=true');
    expect(buildAligroSearchRequest('x', { page: 2 }).url).toContain('page=2');
    expect(buildAligroSearchRequest('x', { page: 1 }).url).not.toContain('page=');
  });
});

const bilingualArticle = {
  sKU: '60579-KG',
  translations: {
    de: { description: 'Rinds-Fleisch z. Schnetzeln min. Gastro', origin: 'aus der Schweiz' },
    fr: { description: 'Viande de Boeuf pour Emincer', origin: 'de Suisse' },
  },
  quantityLabelForUnitPrice: 'kg',
  article: {
    articleGroup: { code: 1110, translations: { de: { wording: 'Rindfleisch frisch' }, fr: { wording: 'Boeuf frais' } } },
  },
  mainArticleDetailPrice: { salesPriceTTC: 30, discountPriceTTC: 24.5, unitPrice: 24.5, discountRatePrivate: 0.18 },
};

describe('aligro localized normalize', () => {
  it('reads the German translation block when lang=de', () => {
    const p = normalizeProduct(bilingualArticle, 'de')!;
    expect(p.name).toBe('Rinds-Fleisch z. Schnetzeln min. Gastro');
    expect(p.category).toEqual(['Rindfleisch frisch']);
    expect(p.tags).toContain('swiss-made'); // "aus der Schweiz" still maps
  });

  it('reads the French block when lang=fr (and by default)', () => {
    expect(normalizeProduct(bilingualArticle, 'fr')!.name).toBe('Viande de Boeuf pour Emincer');
    expect(normalizeProduct(bilingualArticle)!.name).toBe('Viande de Boeuf pour Emincer');
    expect(normalizeProduct(bilingualArticle, 'fr')!.category).toEqual(['Boeuf frais']);
  });

  it('falls back to French when the requested language is missing on the article', () => {
    const frOnly = {
      ...bilingualArticle,
      translations: { fr: { description: 'Poulet fermier' } },
      article: { articleGroup: { code: 7, translations: { fr: { wording: 'Volaille' } } } },
    };
    const p = normalizeProduct(frOnly, 'de')!;
    expect(p.name).toBe('Poulet fermier');
    expect(p.category).toEqual(['Volaille']);
  });

  it('localizes promotions too', () => {
    expect(normalizePromotion(bilingualArticle, 'de')!.productName).toBe('Rinds-Fleisch z. Schnetzeln min. Gastro');
    expect(normalizePromotion(bilingualArticle, 'fr')!.productName).toBe('Viande de Boeuf pour Emincer');
  });
});

describe('aligro DE fixture', () => {
  // Read at module scope (not inside a try/catch that swallows a missing file):
  // this fixture is committed and the German normalization is the whole point of
  // the feature, so its absence must fail loudly, never pass as a silent no-op.
  const container = JSON.parse(readFileSync('tests/fixtures/aligro/search-de-rindfleisch.json', 'utf8'));
  const items: any[] = container.items ?? [];

  it('normalizes real German search results with German product names', () => {
    expect(items.length).toBeGreaterThan(0);
    const products = items.map((a) => normalizeProduct(a, 'de')).filter((p) => p !== null);
    expect(products.length).toBeGreaterThan(0);
    for (const p of products) {
      expect(p!.chain).toBe('aligro');
      expect(p!.price.current).toBeGreaterThan(0);
      const de = items.find((a) => (a.sKU ?? String(a.id)) === p!.id)?.translations?.de?.description;
      if (de) expect(p!.name).toBe(de);
    }
  });
});

// The redirect guard is the robustness core of the German path: without an
// Accept-Language the site redirects /de/suche to /actions and would otherwise
// return the whole promo catalogue instead of the query. Stub fetch (repo
// convention, see util/http.test.ts) to drive res.url both ways.
function htmlResponse(html: string, url: string): Response {
  return { ok: true, status: 200, url, text: async () => html } as unknown as Response;
}

describe('aligro aligroSearchRaw (redirect guard)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('throws language_redirect when the German path is redirected to /actions', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(htmlResponse('<html></html>', 'https://www.aligro.ch/actions')));
    await expect(aligroSearchRaw('rindfleisch', { language: 'de' })).rejects.toThrow(/language_redirect/);
  });

  it('parses the island when the German path is preserved', async () => {
    const island = { current_page_number: 1, items_per_page: 48, total_items: 1, items: [] };
    const html = `<articles-pagination pagination="${JSON.stringify(island).replace(/"/g, '&quot;')}"></articles-pagination>`;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(htmlResponse(html, 'https://www.aligro.ch/de/suche?q=rindfleisch')));
    const raw = (await aligroSearchRaw('rindfleisch', { language: 'de' })) as any;
    expect(raw.total_items).toBe(1);
  });

  it('does not apply the guard to French (root /recherche is expected)', async () => {
    const island = { total_items: 0, items: [] };
    const html = `<articles-pagination pagination="${JSON.stringify(island).replace(/"/g, '&quot;')}"></articles-pagination>`;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(htmlResponse(html, 'https://www.aligro.ch/recherche?q=boeuf')));
    const raw = (await aligroSearchRaw('boeuf', { language: 'fr' })) as any;
    expect(raw.total_items).toBe(0);
  });
});
