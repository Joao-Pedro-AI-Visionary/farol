// Typed configuration from the environment. Secrets are deliberately NOT
// part of AppConfig, so the config object can be logged or shown safely;
// they are read through the dedicated functions at the bottom.

import { parseHHMM, type LocalTime } from './time.ts';

export interface Thresholds {
  /** Local times the collector is expected to run (horizon-go: 07:30 and 16:30). */
  readonly collectionSlots: readonly LocalTime[];
  readonly timezone: string;
  /** A slot only counts as due once this many minutes have passed (Render cold start + boot catch-up). */
  readonly collectionGraceMin: number;
  /** The newest fetch may start this many minutes before the slot and still count. */
  readonly collectionToleranceMin: number;
  /** The built-in scorer scores within seconds of a fetch; older unscored items mean trouble. */
  readonly maxUnscoredAgeMin: number;
  /** With items waiting, the newest score must be at most this old. */
  readonly heartbeatMaxLagMin: number;
}

export interface ObserveConfig {
  /** Gap between the two queue-depth samples used for the trend check. */
  readonly trendWindowSec: number;
  /** A first response slower than this is treated as a cold start. */
  readonly coldStartMs: number;
  /** After a cold start, wait this long so a boot catch-up collection can land before sampling. */
  readonly coldStartSettleSec: number;
  /** Public scan: highest number of item ids probed above the newest feed item. */
  readonly scanMaxProbes: number;
  /** Public scan: stop after this many consecutive missing ids (the id sequence has gaps). */
  readonly scanMissLimit: number;
  readonly requestTimeoutMs: number;
}

export interface DistributionPolicy {
  /** Smallest allowed gap between batch mean and the 7-day mean. */
  readonly minMeanTolerance: number;
  /** Allowed gap also grows as sigmaFactor * sd / sqrt(n). */
  readonly sigmaFactor: number;
  /** From this batch size on, a batch with zero spread is rejected (a broken model repeats one score). */
  readonly minSampleForSpread: number;
  /** Baseline needs at least this many scored items from the last 7 days. */
  readonly minBaseline: number;
}

export interface RepairConfig {
  /** Hard cap on items scored per repair (spend fence). */
  readonly maxItemsPerRepair: number;
  /** Writes to the LIVE Horizon need an explicit opt-in. */
  readonly liveWritesEnabled: boolean;
  readonly killSwitch: boolean;
  /** Abort before any write when more than this share of items fail to score. */
  readonly maxStageFailureRate: number;
  readonly distribution: DistributionPolicy;
  /** After the writes, wait for dedup/projection, then re-check, up to this many times. */
  readonly postCommitAttempts: number;
  readonly postCommitDelaySec: number;
}

export interface LlmConfig {
  /** OpenAI-compatible base URL, e.g. the Sprites OpenRouter gateway URL, ending before /chat/completions. */
  readonly baseUrl: string;
  readonly model: string;
}

export type AdminMode = 'gateway' | 'env-token' | 'none';

export interface AppConfig {
  readonly dataDir: string;
  readonly host: string;
  readonly port: number;
  /** Public read base URL of the real Horizon API. */
  readonly liveBaseUrl: string;
  /**
   * Admin access to the real Horizon. `gateway` = Sprites Custom API connector (token never enters the Sprite);
   * `env-token` = HORIZON_ADMIN_TOKEN from the environment; `none` = no admin access configured.
   */
  readonly liveAdmin: { readonly mode: AdminMode; readonly baseUrl: string };
  readonly llm: LlmConfig | null;
  /**
   * A scheduled run guards the latest due collection slot; its deadline is that
   * slot plus this many minutes (default 75: 07:30 -> 08:45, 16:30 -> 17:45, i.e.
   * the 08:15/17:15 wake plus its 20 min budget plus 10 min margin).
   */
  readonly deadlineAfterSlotMin: number;
  readonly thresholds: Thresholds;
  readonly observe: ObserveConfig;
  readonly repair: RepairConfig;
  /** Break-it-now may run at most once per this many seconds. */
  readonly breakCooldownSec: number;
  /**
   * FAROL_READONLY=on: no action routes at all (no break-it-now). For a public,
   * read-only view; the full control room stays behind the Sprite's private URL auth.
   */
  readonly readOnly: boolean;
}

export type Env = Readonly<Record<string, string | undefined>>;

function num(env: Env, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  const v = Number(raw);
  if (!Number.isFinite(v) || v < min || v > max) {
    throw new Error(`${key} must be a number in [${min}, ${max}], got ${JSON.stringify(raw)}`);
  }
  return v;
}

function flag(env: Env, key: string): boolean {
  const v = (env[key] ?? '').trim().toLowerCase();
  return v === 'on' || v === '1' || v === 'true' || v === 'yes';
}

function url(env: Env, key: string, fallback: string | null): string | null {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${key} is not a valid URL`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error(`${key} must be http(s)`);
  return raw.replace(/\/+$/, '');
}

export const DEFAULT_LIVE_BASE_URL = 'https://horizon-api-bzpg.onrender.com';

export function loadConfig(env: Env = process.env): AppConfig {
  const liveBaseUrl = url(env, 'HORIZON_API_URL', DEFAULT_LIVE_BASE_URL) ?? DEFAULT_LIVE_BASE_URL;
  const gateway = url(env, 'HORIZON_ADMIN_GATEWAY_URL', null);
  const hasToken = (env['HORIZON_ADMIN_TOKEN'] ?? '').trim() !== '';
  const liveAdmin: AppConfig['liveAdmin'] = gateway
    ? { mode: 'gateway', baseUrl: gateway }
    : hasToken
      ? { mode: 'env-token', baseUrl: liveBaseUrl }
      : { mode: 'none', baseUrl: liveBaseUrl };

  const llmBase = url(env, 'FAROL_LLM_BASE_URL', null);
  const llmModel = env['FAROL_LLM_MODEL']?.trim();
  const llm: LlmConfig | null = llmBase && llmModel ? { baseUrl: llmBase, model: llmModel } : null;

  const slots = (env['FAROL_COLLECTION_SLOTS'] ?? '07:30,16:30').split(',').map(parseHHMM);

  return {
    dataDir: env['FAROL_DATA_DIR']?.trim() || 'data',
    host: env['FAROL_HOST']?.trim() || '0.0.0.0',
    port: num(env, 'PORT', 8080, 1, 65535),
    liveBaseUrl,
    liveAdmin,
    llm,
    deadlineAfterSlotMin: num(env, 'FAROL_DEADLINE_AFTER_SLOT_MIN', 75, 0, 720),
    thresholds: {
      collectionSlots: slots,
      timezone: env['FAROL_TIMEZONE']?.trim() || 'America/Sao_Paulo',
      collectionGraceMin: num(env, 'FAROL_COLLECTION_GRACE_MIN', 45, 0, 600),
      collectionToleranceMin: num(env, 'FAROL_COLLECTION_TOLERANCE_MIN', 10, 0, 600),
      maxUnscoredAgeMin: num(env, 'FAROL_MAX_UNSCORED_AGE_MIN', 45, 1, 1440),
      heartbeatMaxLagMin: num(env, 'FAROL_HEARTBEAT_MAX_LAG_MIN', 30, 1, 1440),
    },
    observe: {
      trendWindowSec: num(env, 'FAROL_TREND_WINDOW_SEC', 60, 0, 900),
      coldStartMs: num(env, 'FAROL_COLD_START_MS', 15_000, 1000, 300_000),
      coldStartSettleSec: num(env, 'FAROL_COLD_START_SETTLE_SEC', 90, 0, 900),
      scanMaxProbes: num(env, 'FAROL_SCAN_MAX_PROBES', 60, 1, 500),
      scanMissLimit: num(env, 'FAROL_SCAN_MISS_LIMIT', 15, 1, 200),
      requestTimeoutMs: num(env, 'FAROL_REQUEST_TIMEOUT_MS', 90_000, 1000, 300_000),
    },
    repair: {
      maxItemsPerRepair: num(env, 'FAROL_MAX_ITEMS_PER_REPAIR', 25, 1, 100),
      liveWritesEnabled: flag(env, 'FAROL_LIVE_WRITES'),
      killSwitch: flag(env, 'FAROL_KILL_SWITCH'),
      maxStageFailureRate: num(env, 'FAROL_MAX_STAGE_FAILURE_RATE', 0.5, 0, 1),
      distribution: {
        minMeanTolerance: num(env, 'FAROL_DIST_MIN_MEAN_TOLERANCE', 1.5, 0, 10),
        sigmaFactor: num(env, 'FAROL_DIST_SIGMA_FACTOR', 3, 0, 10),
        minSampleForSpread: num(env, 'FAROL_DIST_MIN_SAMPLE_FOR_SPREAD', 5, 2, 100),
        minBaseline: num(env, 'FAROL_DIST_MIN_BASELINE', 20, 1, 10_000),
      },
      postCommitAttempts: num(env, 'FAROL_POST_COMMIT_ATTEMPTS', 4, 1, 20),
      postCommitDelaySec: num(env, 'FAROL_POST_COMMIT_DELAY_SEC', 15, 0, 600),
    },
    breakCooldownSec: num(env, 'FAROL_BREAK_COOLDOWN_SEC', 120, 0, 3600),
    readOnly: flag(env, 'FAROL_READONLY'),
  };
}

/** The Horizon admin token. Only for `env-token` mode; never stored in AppConfig, never logged. */
export function readAdminToken(env: Env = process.env): string | null {
  const t = (env['HORIZON_ADMIN_TOKEN'] ?? '').trim();
  return t === '' ? null : t;
}

/** Optional LLM key for local development; on the Sprite the connector gateway attaches the credential. */
export function readLlmKey(env: Env = process.env): string | null {
  const t = (env['FAROL_LLM_API_KEY'] ?? '').trim();
  return t === '' ? null : t;
}
