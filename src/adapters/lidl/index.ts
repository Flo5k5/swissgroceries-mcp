import type {
  StoreAdapter, AdapterResult, AdapterError,
  NormalizedProduct, NormalizedStore, NormalizedPromotion,
  SearchQuery, StoreQuery, PromotionQuery,
} from '../types.js';
import {
  lidlFetch, lidlSearchFetch, localeForLanguage, lidlProductPageFetch, pageLocaleForLanguage,
} from './client.js';
import {
  normalizeSearchProduct, normalizeStore, normalizePromotion,
  extractLdJsonProduct, normalizeLdJsonProduct,
} from './normalize.js';
import { ok, err } from '../../util/adapter-result.js';
import { haversineKm } from '../../util/haversine.js';
import { catalogLanguage, type SwissLanguage } from '../../services/language.js';
import { LidlCampaignGroupsSchema, LidlCampaignSchema, LidlSearchResponseSchema } from './schemas.js';

function classify(e: unknown): AdapterError {
  if (e instanceof Error && (e as any).code === 'schema_mismatch') {
    return { code: 'schema_mismatch', sample: (e as any).sample ?? '' };
  }
  const msg = e instanceof Error ? e.message : String(e);
  if (/429/.test(msg)) return { code: 'rate_limited' };
  if (/404/.test(msg)) return { code: 'not_found' };
  return { code: 'unavailable', reason: msg };
}

export const DEFAULT_STORE = process.env.LIDL_DEFAULT_STORE ?? 'CH0149';

interface CampaignCache {
  campaigns: any[];
  products: any[];
  expires: number;
}

export class LidlAdapter implements StoreAdapter {
  readonly chain = 'lidl' as const;
  readonly capabilities = {
    productSearch: true,
    productDetail: true,
    storeSearch: true,
    promotions: true,
    perStoreStock: false,
    perStorePricing: false,
  };

  // Keyed by language: the leaflet is localized, so a fr and a de load are
  // distinct payloads that must not share a cache slot.
  private cache = new Map<SwissLanguage, CampaignCache>();

  private async loadCampaigns(language: SwissLanguage): Promise<CampaignCache> {
    const cached = this.cache.get(language);
    if (cached && Date.now() < cached.expires) {
      return cached;
    }
    const rawGroups = await lidlFetch('digital-leaflet.lidlplus.com', '/api/v1/CH/campaignGroups', undefined, false, language);
    const groupsParsed = LidlCampaignGroupsSchema.safeParse(rawGroups);
    if (!groupsParsed.success) {
      throw Object.assign(new Error('schema_mismatch'), {
        code: 'schema_mismatch',
        sample: JSON.stringify(rawGroups).slice(0, 500),
      });
    }
    // Real shape: { groups: [ { title, campaigns: [{id, title, ...}] } ] }
    const campaignRefs: any[] = (groupsParsed.data.groups ?? []).flatMap((g: any) => g.campaigns ?? []);
    const ids: string[] = campaignRefs.map((c: any) => c.id ?? c.campaignId).filter(Boolean);
    const rawCampaigns = await Promise.all(
      ids.slice(0, 5).map((id) =>
        lidlFetch('digital-leaflet.lidlplus.com', `/api/v1/CH/campaigns/${id}`, undefined, false, language).catch(() => null),
      ),
    );
    const validCampaigns = rawCampaigns.filter(Boolean).filter((raw) => {
      const cp = LidlCampaignSchema.safeParse(raw);
      return cp.success;
    });
    const entry: CampaignCache = {
      campaigns: validCampaigns,
      // Real campaign shape: campaign.products (array of product objects)
      products: validCampaigns.flatMap((c: any) => c.products ?? c.items ?? []),
      expires: Date.now() + 30 * 60 * 1000,
    };
    this.cache.set(language, entry);
    return entry;
  }

  async searchProducts(q: SearchQuery): Promise<AdapterResult<NormalizedProduct[]>> {
    try {
      // Public web storefront search: the full catalogue, localized by `locale`.
      // Replaces the old flyer-only substring match, which saw just the handful
      // of products in the current weekly leaflet and only in German.
      const locale = localeForLanguage(q.language);
      const raw = await lidlSearchFetch(locale, q.query);
      const parsed = LidlSearchResponseSchema.safeParse(raw);
      if (!parsed.success) {
        return err({ code: 'schema_mismatch', sample: JSON.stringify(raw).slice(0, 500) } as AdapterError);
      }
      const offset = q.offset ?? 0;
      const limit = q.limit ?? 20;
      const records = (parsed.data.items ?? [])
        .filter((it) => it.type === 'product' && it.gridbox?.data)
        .map((it) => it.gridbox!.data as Parameters<typeof normalizeSearchProduct>[0])
        // Drop hits without a usable price (e.g. "from"/variant listings priced 0
        // at grid level): a CHF 0.00 product can't be ranked and breaks the
        // positive-price contract downstream consumers rely on.
        .filter((d) => typeof d.price?.price === 'number' && d.price.price > 0);
      // Normalize only the requested window — keyfacts HTML parsing per hit isn't
      // free, and the API returns the whole catalogue slice unpaged.
      return ok(records.slice(offset, offset + limit).map(normalizeSearchProduct));
    } catch (e) {
      return err(classify(e));
    }
  }

  async getProduct(id: string, language?: 'de' | 'fr' | 'it' | 'en'): Promise<AdapterResult<NormalizedProduct | null>> {
    // Localized product detail via the web storefront: `/p/{locale}/x/p{id}`
    // resolves by item id and carries a schema.org ld+json Product. This keys on
    // the SAME item ids as searchProducts — the leaflet lidlplus.com API keys
    // products differently and can't answer a storefront id.
    try {
      const html = await lidlProductPageFetch(pageLocaleForLanguage(language), id);
      const ld = extractLdJsonProduct(html);
      return ok(ld ? normalizeLdJsonProduct(ld) : null);
    } catch (e) {
      const msg = e instanceof Error ? e.message : '';
      if (/404/.test(msg)) return ok(null);
      return err(classify(e));
    }
  }

  async searchStores(q: StoreQuery): Promise<AdapterResult<NormalizedStore[]>> {
    try {
      // Real stores API: v2/CH returns an array with storeKey, name, address, postalCode, locality, location
      const stores = await lidlFetch('stores.lidlplus.com', '/api/v2/CH', {
        countryCode: 'CH',
        latitude: String(q.near.lat),
        longitude: String(q.near.lng),
        radius: String((q.radiusKm ?? 5) * 1000),
      });
      const list: any[] = Array.isArray(stores) ? stores : [];
      const radius = q.radiusKm ?? 5;
      return ok(
        list
          .map(normalizeStore)
          .filter((s) => haversineKm(q.near, s.location) <= radius)
          .slice(0, q.limit ?? 20),
      );
    } catch (e) {
      return err(classify(e));
    }
  }

  async getPromotions(q: PromotionQuery): Promise<AdapterResult<NormalizedPromotion[]>> {
    // Localized: the digital-leaflet API translates campaign titles AND product
    // names by Accept-Language (bare ISO code — see lidlFetch). The campaign
    // payload already carries the right-language names, so normalizePromotion
    // reads a single title field and needs no language argument itself.
    try {
      const language = catalogLanguage(q.language);
      const { products } = await this.loadCampaigns(language);
      let promos = products.map(normalizePromotion);
      if (q.query) {
        const needle = q.query.toLowerCase();
        promos = promos.filter((p) => p.productName.toLowerCase().includes(needle));
      }
      if (q.endingWithinDays !== undefined) {
        // Lidl campaign-list products don't carry validUntil dates; skip the filter
        // when no item has it, otherwise we'd silently return [].
        const hasAnyValidUntil = promos.some((p) => p.validUntil);
        if (hasAnyValidUntil) {
          const cutoff = Date.now() + q.endingWithinDays * 24 * 3600 * 1000;
          promos = promos.filter((p) => p.validUntil && Date.parse(p.validUntil) <= cutoff);
        }
      }
      return ok(promos);
    } catch (e) {
      return err(classify(e));
    }
  }
}
