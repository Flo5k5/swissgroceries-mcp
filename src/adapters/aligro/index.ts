import type {
  StoreAdapter, AdapterResult, AdapterError,
  NormalizedProduct, NormalizedStore, NormalizedPromotion,
  SearchQuery, StoreQuery, PromotionQuery,
} from '../types.js';
import { aligroSearchRaw, aligroProductRaw } from './client.js';
import { normalizeProduct, normalizePromotion, type AligroLang } from './normalize.js';
import { ALIGRO_STORES } from './markets.js';
import { ok, err } from '../../util/adapter-result.js';
import { haversineKm } from '../../util/haversine.js';
import { AligroSearchContainerSchema, AligroArticleSchema } from './schemas.js';

function classify(e: unknown): AdapterError {
  const msg = e instanceof Error ? e.message : String(e);
  if (/429/.test(msg)) return { code: 'rate_limited' };
  if (/404/.test(msg)) return { code: 'not_found' };
  if (/island_not_found/.test(msg)) return { code: 'schema_mismatch', sample: msg.slice(0, 200) };
  return { code: 'unavailable', reason: msg };
}

/**
 * Aligro (Groupe Demaurex cash & carry, French-speaking Switzerland).
 *
 * Aligro publishes prices online ONLY for items currently "en action" (weekly
 * promotions); regular catalogue prices are in-store only. The adapter is
 * therefore strongest on promotions and returns priced items from search;
 * out-of-action items are dropped there (no price to expose). getProduct is the
 * exception: an explicit id lookup surfaces the localized detail even for an
 * out-of-action article (price 0, in-store only). Uniquely, Aligro can surface
 * NEXT week's promotions via the client's `nextWeek` option.
 *
 * Store search is answered from a static list of Aligro's fixed cash & carry
 * network (see markets.ts): the chain has no store API with geo, but its market
 * list is small and stable, with coordinates resolved from the bundled Swiss
 * ZIP dataset. This lets Aligro's (promotion-priced) products participate in
 * distance-based shopping plans.
 */
export class AligroAdapter implements StoreAdapter {
  readonly chain = 'aligro' as const;
  readonly capabilities = {
    productSearch: true, // returns only in-action (priced) items
    productDetail: true, // /produits/{sku} data island, localized by path
    storeSearch: true, // static market network, ZIP-resolved coordinates
    promotions: true, // core strength: keyword-scoped weekly promotions
    perStoreStock: false,
    perStorePricing: false,
  };

  async searchProducts(q: SearchQuery): Promise<AdapterResult<NormalizedProduct[]>> {
    try {
      // Aligro serves French and German; other languages fall back to French.
      const lang: AligroLang = q.language === 'de' ? 'de' : 'fr';
      const raw = await aligroSearchRaw(q.query, { page: 1, language: lang });
      const parsed = AligroSearchContainerSchema.safeParse(raw);
      if (!parsed.success) {
        return err({ code: 'schema_mismatch', sample: JSON.stringify(raw).slice(0, 500) });
      }
      const limit = q.limit ?? 24;
      const items = (parsed.data.items ?? [])
        .map((a) => normalizeProduct(a, lang))
        .filter((p): p is NormalizedProduct => p !== null)
        .slice(0, limit);
      return ok(items);
    } catch (e) {
      return err(classify(e));
    }
  }

  async getProduct(
    id: string,
    language?: 'de' | 'fr' | 'it' | 'en',
  ): Promise<AdapterResult<NormalizedProduct | null>> {
    try {
      // The detail page resolves by sku alone (slug is cosmetic) and is
      // localized by path — see aligroProductRaw. Aligro serves fr/de only;
      // anything else (incl. an omitted language) falls back to French — a
      // deliberate deviation from the interface's German default, since Aligro
      // is a French-speaking-Switzerland chain (same as its searchProducts).
      const lang: AligroLang = language === 'de' ? 'de' : 'fr';
      const raw = await aligroProductRaw(id, language);
      if (raw == null) return ok(null);
      const parsed = AligroArticleSchema.safeParse(raw);
      if (!parsed.success) {
        return err({ code: 'schema_mismatch', sample: JSON.stringify(raw).slice(0, 500) });
      }
      // requirePrice:false — surface the article's detail even when it has no
      // online price (out of action); price.current is then 0 (in-store only).
      return ok(normalizeProduct(parsed.data, lang, { requirePrice: false }));
    } catch (e) {
      return err(classify(e));
    }
  }

  async searchStores(q: StoreQuery): Promise<AdapterResult<NormalizedStore[]>> {
    // Aligro's market network is a fixed, statically-known list (markets.ts),
    // so store search is a local radius filter — no network call needed.
    const radius = q.radiusKm ?? 5;
    return ok(ALIGRO_STORES.filter((s) => haversineKm(q.near, s.location) <= radius));
  }

  async getPromotions(q: PromotionQuery): Promise<AdapterResult<NormalizedPromotion[]>> {
    try {
      // Aligro's whole site is its weekly "actions" catalogue, but the results
      // are keyword-scoped — there is no meaningful all-promos query.
      if (!q.query || !q.query.trim()) {
        return err({ code: 'unavailable', reason: 'Aligro promotions require a search keyword' });
      }
      const lang: AligroLang = q.language === 'de' ? 'de' : 'fr';
      const raw = await aligroSearchRaw(q.query, { page: 1, language: lang });
      const parsed = AligroSearchContainerSchema.safeParse(raw);
      if (!parsed.success) {
        return err({ code: 'schema_mismatch', sample: JSON.stringify(raw).slice(0, 500) });
      }
      const promos = (parsed.data.items ?? [])
        .map((a) => normalizePromotion(a, lang))
        .filter((p): p is NormalizedPromotion => p !== null);
      return ok(promos);
    } catch (e) {
      return err(classify(e));
    }
  }
}
