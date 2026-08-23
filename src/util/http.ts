/**
 * HTTP layer facade — delegates to @flo5k5/http (shared foundation).
 *
 * The previous local implementation (retry, TTL cache, per-host throttle,
 * circuit breaker, fetch-freshness tracking) now lives in @flo5k5/http;
 * behavior is identical, plus 429 Retry-After handling and optional
 * per-request timeout. Env switch renamed: FLO_HTTP_DISABLE_CACHE=1.
 */
export { httpJson, withFetchMeta, _resetHttpState } from '@5k5-org/http';
export type { HttpOptions as HttpOpts, FetchMeta } from '@5k5-org/http';
