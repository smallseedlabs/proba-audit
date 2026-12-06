import type { ClickHouseClient } from '@clickhouse/client';
import {
  METRIC_QUERY_DEFAULT_LIMIT,
  METRIC_QUERY_MAX_LIMIT,
  PERIOD_DELTA_SQL,
  alignWindow,
  type AccountRef,
  type CampaignBinding,
  type ChangedWindow,
  type MetricsFreshness,
  type Clock,
  type MetricAggregate,
  type RollupAggregateFilter,
  type MetricObservation,
  type MetricObservationFilter,
  type MetricRollup,
  type MetricsStore,
  type RollupFilter,
  type RollupRequest,
  type UpsertResult,
} from '@smallseedlabs/proba-audit-core';
import { SystemClock } from '../runtime/system.js';

const TS = (name: string) => `parseDateTime64BestEffort({${name}:String}, 3, 'UTC')`;

interface ObservationRow {
  workspace_id: string;
  platform: MetricObservation['platform'];
  account_id: string;
  campaign_id: string;
  adset_id: string;
  ad_id: string;
  granularity: MetricObservation['granularity'];
  period_start: string;
  period_end: string;
  impressions: number;
  clicks: number;
  spend: number;
  conversions: number;
  reach: number | null;
  video_views: number | null;
  revenue: number | null;
  currency: string;
  timezone: string | null;
  fetched_at: string;
  revision: number;
  source_ref: string | null;
}

export function toObservationRow(workspaceId: string, o: MetricObservation): ObservationRow {
  return {
    workspace_id: workspaceId,
    platform: o.platform,
    account_id: o.accountId,
    campaign_id: o.campaignId,
    adset_id: o.adsetId ?? '',
    ad_id: o.adId ?? '',
    granularity: o.granularity,
    period_start: o.periodStart,
    period_end: o.periodEnd,
    impressions: o.metrics.impressions,
    clicks: o.metrics.clicks,
    spend: o.metrics.spend,
    conversions: o.metrics.conversions,
    reach: o.metrics.reach ?? null,
    video_views: o.metrics.videoViews ?? null,
    revenue: o.metrics.revenue ?? null,
    currency: o.currency,
    timezone: o.timezone ?? null,
    fetched_at: o.fetchedAt,
    revision: o.revision,
    source_ref: o.sourceRef ?? null,
  };
}

export function fromObservationRow(r: ObservationRow): MetricObservation {
  return {
    version: 1,
    platform: r.platform,
    accountId: r.account_id,
    campaignId: r.campaign_id,
    ...(r.adset_id !== '' ? { adsetId: r.adset_id } : {}),
    ...(r.ad_id !== '' ? { adId: r.ad_id } : {}),
    granularity: r.granularity,
    periodStart: r.period_start,
    periodEnd: r.period_end,
    metrics: {
      impressions: Number(r.impressions),
      clicks: Number(r.clicks),
      spend: Number(r.spend),
      conversions: Number(r.conversions),
      ...(r.reach !== null ? { reach: Number(r.reach) } : {}),
      ...(r.video_views !== null ? { videoViews: Number(r.video_views) } : {}),
      ...(r.revenue !== null ? { revenue: Number(r.revenue) } : {}),
    },
    currency: r.currency,
    ...(r.timezone !== null ? { timezone: r.timezone } : {}),
    fetchedAt: r.fetched_at,
    revision: Number(r.revision),
    ...(r.source_ref !== null ? { sourceRef: r.source_ref } : {}),
  };
}

interface RollupRow {
  workspace_id: string;
  platform: MetricRollup['platform'];
  account_id: string;
  campaign_id: string;
  adset_id: string;
  ad_id: string;
  source_granularity: MetricRollup['sourceGranularity'];
  bucket_start: string;
  currency: string;
  impressions: number;
  clicks: number;
  spend: number;
  conversions: number;
  video_views: number | null;
  revenue: number | null;
  observation_count: number;
  computed_at: string;
  /** Daily table only. */
  timezone?: string;
  bucket_date?: string;
}

function fromRollupRow(r: RollupRow, bucket: MetricRollup['bucket']): MetricRollup {
  return {
    platform: r.platform,
    accountId: r.account_id,
    campaignId: r.campaign_id,
    ...(r.adset_id !== '' ? { adsetId: r.adset_id } : {}),
    ...(r.ad_id !== '' ? { adId: r.ad_id } : {}),
    sourceGranularity: r.source_granularity,
    bucket,
    bucketStart: r.bucket_start,
    ...(bucket === 'day' && r.timezone !== undefined ? { timezone: r.timezone } : {}),
    ...(bucket === 'day' && r.bucket_date !== undefined ? { bucketDate: r.bucket_date } : {}),
    currency: r.currency,
    metrics: {
      impressions: Number(r.impressions),
      clicks: Number(r.clicks),
      spend: Number(r.spend),
      conversions: Number(r.conversions),
      ...(r.video_views !== null ? { videoViews: Number(r.video_views) } : {}),
      ...(r.revenue !== null ? { revenue: Number(r.revenue) } : {}),
    },
    observationCount: Number(r.observation_count),
    computedAt: r.computed_at,
  };
}

interface Where {
  sql: string;
  params: Record<string, unknown>;
}

function buildWhere(
  f: {
    workspaceId: string;
    platform?: string;
    accountId?: string;
    campaignId?: string;
    adsetId?: string;
    adId?: string;
    from?: string;
    to?: string;
  },
  granularityColumn: string,
  granularity: string | undefined,
  timeColumn: string
): Where {
  // The workspace is not optional: every read is scoped to it.
  const clauses: string[] = ['workspace_id = {workspaceId:String}'];
  const params: Record<string, unknown> = { workspaceId: f.workspaceId };
  const eq = (column: string, name: string, value: string | undefined): void => {
    if (value === undefined) return;
    clauses.push(`${column} = {${name}:String}`);
    params[name] = value;
  };
  eq('platform', 'platform', f.platform);
  eq('account_id', 'accountId', f.accountId);
  eq('campaign_id', 'campaignId', f.campaignId);
  eq('adset_id', 'adsetId', f.adsetId);
  eq('ad_id', 'adId', f.adId);
  eq(granularityColumn, 'granularity', granularity);
  if (f.from !== undefined) {
    clauses.push(`${timeColumn} >= ${TS('from')}`);
    params.from = f.from;
  }
  if (f.to !== undefined) {
    clauses.push(`${timeColumn} < ${TS('to')}`);
    params.to = f.to;
  }
  return { sql: `WHERE ${clauses.join(' AND ')}`, params };
}

export interface ClickHouseMetricsStoreOptions {
  client: ClickHouseClient;
  clock?: Clock;
  ownsClient?: boolean;
}

/** See changedSince. */
const WATERMARK_SAFETY_MS = 2000;

/** Timezone names are interpolated into SQL (ClickHouse needs a constant), so only accept plain IANA names. */
function isSafeTimeZone(tz: string): boolean {
  if (!/^[A-Za-z0-9_+\-/]+$/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const KEY_COLUMNS = 'platform, account_id, campaign_id, adset_id, ad_id, granularity, period_start';

/**
 * MetricsStore on ClickHouse. Observations live in a ReplacingMergeTree keyed
 * on revision (always read with FINAL); rollups are recomputed from the latest
 * revisions and replace earlier rows.
 */
export class ClickHouseMetricsStore implements MetricsStore {
  private readonly client: ClickHouseClient;
  private readonly clock: Clock;
  private readonly ownsClient: boolean;

  constructor(options: ClickHouseMetricsStoreOptions) {
    this.client = options.client;
    this.clock = options.clock ?? new SystemClock();
    this.ownsClient = options.ownsClient ?? false;
  }

  async upsertObservations(workspaceId: string, observations: MetricObservation[]): Promise<UpsertResult> {
    if (observations.length === 0) return { written: 0, skippedStale: 0 };

    // Highest revision per key within the batch wins.
    const batch = new Map<string, MetricObservation>();
    for (const o of observations) {
      const k = this.key(o);
      const prev = batch.get(k);
      if (!prev || o.revision >= prev.revision) batch.set(k, o);
    }
    const candidates = [...batch.values()];

    // Revisions already stored for the campaigns and period span in this batch.
    const times = candidates.map((o) => Date.parse(o.periodStart));
    const triples = new Map(candidates.map((o) => [`${o.platform}|${o.accountId}|${o.campaignId}`, o]));
    const stored = await this.rows<{ platform: string; account_id: string; campaign_id: string; adset_id: string; ad_id: string; granularity: string; period_start: string; revision: number }>(
      `SELECT ${KEY_COLUMNS}, revision FROM metric_observations FINAL
       WHERE workspace_id = {w:String}
         AND has(arrayZip({p:Array(String)}, {a:Array(String)}, {c:Array(String)}), (toString(platform), account_id, campaign_id))
         AND period_start >= ${TS('min')} AND period_start <= ${TS('max')}`,
      {
        w: workspaceId,
        p: [...triples.values()].map((o) => o.platform),
        a: [...triples.values()].map((o) => o.accountId),
        c: [...triples.values()].map((o) => o.campaignId),
        min: new Date(Math.min(...times)).toISOString(),
        max: new Date(Math.max(...times)).toISOString(),
      }
    );
    const storedRevision = new Map(
      stored.map((s) => [
        [s.platform, s.account_id, s.campaign_id, s.adset_id, s.ad_id, s.granularity, new Date(s.period_start).toISOString()].join('|'),
        Number(s.revision),
      ])
    );

    const toWrite = candidates.filter((o) => {
      const current = storedRevision.get(this.key(o));
      return current === undefined || current <= o.revision;
    });
    if (toWrite.length > 0) {
      await this.client.insert({ table: 'metric_observations', values: toWrite.map((o) => toObservationRow(workspaceId, o)), format: 'JSONEachRow' });
    }
    return { written: toWrite.length, skippedStale: candidates.length - toWrite.length };
  }

  async queryObservations(filter: MetricObservationFilter): Promise<MetricObservation[]> {
    const where = buildWhere(filter, 'granularity', filter.granularity, 'period_start');
    const limit = Math.min(filter.limit ?? METRIC_QUERY_DEFAULT_LIMIT, METRIC_QUERY_MAX_LIMIT);
    const rows = await this.rows<ObservationRow>(
      `SELECT * EXCEPT inserted_at FROM metric_observations FINAL ${where.sql}
       ORDER BY period_start ASC, platform, account_id, campaign_id, adset_id, ad_id, granularity
       LIMIT {limit:UInt32}`,
      { ...where.params, limit }
    );
    return rows.map(fromObservationRow);
  }

  async computeRollups(request: RollupRequest): Promise<number> {
    const { from, to } = alignWindow(request.from, request.to, request.bucket);
    const computedAt = this.clock.isoNow();
    const { workspaceId } = request;
    if (request.bucket === 'hour') return this.rollupHours(workspaceId, from, to, computedAt);

    // Daily buckets are local days in each observation's timezone. A ClickHouse
    // timezone argument must be a constant, so cut the days one timezone at a time.
    const zones = await this.rows<{ tz: string }>(
      `SELECT DISTINCT ifNull(timezone, 'UTC') AS tz FROM metric_observations FINAL
       WHERE workspace_id = {workspaceId:String} AND period_start >= ${TS('from')} AND period_start < ${TS('to')}`,
      { workspaceId, from, to }
    );
    let written = 0;
    for (const { tz } of zones) {
      written += await this.rollupDays(workspaceId, isSafeTimeZone(tz) ? tz : 'UTC', from, to, computedAt);
    }
    return written;
  }

  private async rollupHours(workspaceId: string, from: string, to: string, computedAt: string): Promise<number> {
    const params = { workspaceId, from, to, computedAt };
    const select = `
      SELECT workspace_id, platform, account_id, campaign_id, adset_id, ad_id,
             granularity AS source_granularity,
             toDateTime64(toStartOfHour(period_start, 'UTC'), 3, 'UTC') AS bucket_start,
             currency,
             sum(impressions) AS impressions,
             sum(clicks) AS clicks,
             sum(spend) AS spend,
             sum(conversions) AS conversions,
             sum(video_views) AS video_views,
             sum(revenue) AS revenue,
             toUInt32(count()) AS observation_count,
             ${TS('computedAt')} AS computed_at
      FROM metric_observations FINAL
      -- an hourly rollup only summarises hourly period totals (not cumulative snapshots)
      WHERE workspace_id = {workspaceId:String} AND period_start >= ${TS('from')} AND period_start < ${TS('to')} AND granularity = 'hour' AND ${PERIOD_DELTA_SQL}
      GROUP BY workspace_id, platform, account_id, campaign_id, adset_id, ad_id, source_granularity, bucket_start, currency`;
    const [{ n }] = await this.rows<{ n: number }>(`SELECT count() AS n FROM (${select})`, params);
    if (Number(n) > 0) {
      await this.client.command({
        query: `INSERT INTO metric_rollups_hourly
                (workspace_id, platform, account_id, campaign_id, adset_id, ad_id, source_granularity, bucket_start, currency,
                 impressions, clicks, spend, conversions, video_views, revenue, observation_count, computed_at)
                ${select}`,
        query_params: params,
      });
    }
    return Number(n);
  }

  /**
   * Daily rollups for one timezone. Finds the first and last local day that the
   * window touches, then sums whole days between them (so a day that straddles the
   * window edge is never a partial sum). The output aliases must not reuse the
   * names of observation columns: ClickHouse would resolve `timezone` in the WHERE
   * clause to the constant alias instead of the column.
   */
  private async rollupDays(workspaceId: string, tz: string, from: string, to: string, computedAt: string): Promise<number> {
    const inZone = tz === 'UTC' ? "ifNull(timezone, 'UTC') = 'UTC'" : `timezone = '${tz}'`;
    const dayStart = `toStartOfDay(period_start, '${tz}')`;
    const [range] = await this.rows<{ lo: string; hi: string; n: number }>(
      `SELECT toDateTime64(min(${dayStart}), 3, 'UTC') AS lo, toDateTime64(max(${dayStart}), 3, 'UTC') AS hi, count() AS n
      FROM metric_observations FINAL
      WHERE workspace_id = {workspaceId:String} AND period_start >= ${TS('from')} AND period_start < ${TS('to')} AND ${inZone} AND ${PERIOD_DELTA_SQL}`,
      { workspaceId, from, to }
    );
    if (!range || Number(range.n) === 0) return 0;

    const params = { workspaceId, lo: range.lo, hi: range.hi, computedAt };
    const select = `
      SELECT workspace_id, platform, account_id, campaign_id, adset_id, ad_id,
             granularity AS source_granularity,
             toDateTime64(${dayStart}, 3, 'UTC') AS bucket_start,
             currency,
             sum(impressions) AS impressions,
             sum(clicks) AS clicks,
             sum(spend) AS spend,
             sum(conversions) AS conversions,
             sum(video_views) AS video_views,
             sum(revenue) AS revenue,
             toUInt32(count()) AS observation_count,
             ${TS('computedAt')} AS computed_at,
             '${tz}' AS zone_name,
             toDate(period_start, '${tz}') AS bucket_day
      FROM metric_observations FINAL
      WHERE workspace_id = {workspaceId:String}
        AND ${inZone}
        AND ${PERIOD_DELTA_SQL}
        AND period_start >= ${TS('lo')}
        AND period_start < ${TS('hi')} + INTERVAL 2 DAY
      GROUP BY workspace_id, platform, account_id, campaign_id, adset_id, ad_id, source_granularity, bucket_start, currency, zone_name, bucket_day
      HAVING bucket_start <= ${TS('hi')}`;
    const [{ n }] = await this.rows<{ n: number }>(`SELECT count() AS n FROM (${select})`, params);
    if (Number(n) > 0) {
      await this.client.command({
        query: `INSERT INTO metric_rollups_daily
                (workspace_id, platform, account_id, campaign_id, adset_id, ad_id, source_granularity, bucket_start, currency,
                 impressions, clicks, spend, conversions, video_views, revenue, observation_count, computed_at,
                 timezone, bucket_date)
                ${select}`,
        query_params: params,
      });
    }
    return Number(n);
  }

  async queryRollups(filter: RollupFilter): Promise<MetricRollup[]> {
    const table = filter.bucket === 'hour' ? 'metric_rollups_hourly' : 'metric_rollups_daily';
    const where = buildWhere(filter, 'source_granularity', filter.sourceGranularity, 'bucket_start');
    const limit = Math.min(filter.limit ?? METRIC_QUERY_DEFAULT_LIMIT, METRIC_QUERY_MAX_LIMIT);
    const rows = await this.rows<RollupRow>(
      `SELECT * FROM ${table} FINAL ${where.sql}
       ORDER BY bucket_start ASC, platform, account_id, campaign_id, adset_id, ad_id, source_granularity
       LIMIT {limit:UInt32}`,
      { ...where.params, limit }
    );
    return rows.map((r) => fromRollupRow(r, filter.bucket));
  }

  async aggregateRollups(filter: RollupAggregateFilter): Promise<MetricAggregate[]> {
    if (filter.accounts !== undefined && filter.accounts.length === 0) return [];
    if (filter.campaignIds !== undefined && filter.campaignIds.length === 0) return [];
    const table = filter.bucket === 'hour' ? 'metric_rollups_hourly' : 'metric_rollups_daily';
    const dims = new Set(filter.groupBy);
    const params: Record<string, unknown> = {
      workspaceId: filter.workspaceId,
      from: filter.from,
      to: filter.to,
      limit: Math.min(filter.limit ?? METRIC_QUERY_DEFAULT_LIMIT, METRIC_QUERY_MAX_LIMIT),
    };
    const clauses = [
      'workspace_id = {workspaceId:String}',
      ...(filter.bucket === 'day'
        ? [`bucket_date >= toDate(${TS('from')}, 'UTC')`, `bucket_date < toDate(${TS('to')}, 'UTC')`]
        : [`bucket_start >= ${TS('from')}`, `bucket_start < ${TS('to')}`]),
    ];
    if (filter.accounts !== undefined) {
      clauses.push('has(arrayZip({ap:Array(String)}, {aa:Array(String)}), (toString(platform), account_id))');
      params.ap = filter.accounts.map((a) => a.platform);
      params.aa = filter.accounts.map((a) => a.accountId);
    }
    if (filter.campaignId !== undefined) {
      clauses.push('campaign_id = {campaignId:String}');
      params.campaignId = filter.campaignId;
    }
    if (filter.campaignIds !== undefined) {
      clauses.push('campaign_id IN {campaignIds:Array(String)}');
      params.campaignIds = [...filter.campaignIds];
    }
    if (filter.sourceGranularity !== undefined) {
      clauses.push('source_granularity = {sourceGranularity:String}');
      params.sourceGranularity = filter.sourceGranularity;
    }
    const bucketExpr = filter.bucket === 'day' ? 'toString(bucket_date)' : "formatDateTime(bucket_start, '%Y-%m-%dT%H:%i:%S.000Z', 'UTC')";
    const keys = [
      ...(dims.has('platform') ? ['toString(platform) AS platform'] : []),
      ...(dims.has('account') ? ['account_id'] : []),
      ...(dims.has('campaign') ? ['campaign_id'] : []),
      ...(dims.has('bucket') ? [`${bucketExpr} AS bucket`] : []),
    ];
    const groupCols = [
      ...(dims.has('platform') ? ['platform'] : []),
      ...(dims.has('account') ? ['account_id'] : []),
      ...(dims.has('campaign') ? ['campaign_id'] : []),
      ...(dims.has('bucket') ? ['bucket'] : []),
      'source_granularity',
      'currency',
    ];
    const rows = await this.rows<{
      platform?: MetricAggregate['platform'];
      account_id?: string;
      campaign_id?: string;
      bucket?: string;
      source_granularity: MetricAggregate['sourceGranularity'];
      currency: string;
      impressions: number;
      clicks: number;
      spend: number;
      conversions: number;
      video_views: number | null;
      revenue: number | null;
      observation_count: number;
    }>(
      `SELECT ${[...keys, 'source_granularity', 'currency'].join(', ')},
              sum(impressions) AS impressions, sum(clicks) AS clicks, sum(spend) AS spend,
              sum(conversions) AS conversions, sum(video_views) AS video_views, sum(revenue) AS revenue,
              sum(observation_count) AS observation_count
       FROM ${table} FINAL
       WHERE ${clauses.join(' AND ')}
       GROUP BY ${groupCols.join(', ')}
       ORDER BY ${groupCols.join(', ')}
       LIMIT {limit:UInt32}`,
      params
    );
    return rows.map((r) => ({
      ...(r.platform !== undefined ? { platform: r.platform } : {}),
      ...(r.account_id !== undefined ? { accountId: r.account_id } : {}),
      ...(r.campaign_id !== undefined ? { campaignId: r.campaign_id } : {}),
      ...(r.bucket !== undefined ? { bucket: r.bucket } : {}),
      sourceGranularity: r.source_granularity,
      currency: r.currency,
      metrics: {
        impressions: Number(r.impressions),
        clicks: Number(r.clicks),
        spend: Number(r.spend),
        conversions: Number(r.conversions),
        ...(r.video_views !== null ? { videoViews: Number(r.video_views) } : {}),
        ...(r.revenue !== null ? { revenue: Number(r.revenue) } : {}),
      },
      observationCount: Number(r.observation_count),
    }));
  }

  /**
   * max() of a timestamp is the same with or without FINAL: a superseded row never has a later
   * computed_at / fetched_at than the row that replaced it, so no collapsing is needed here.
   */
  async getFreshness(workspaceId: string, accounts: readonly AccountRef[]): Promise<MetricsFreshness> {
    if (accounts.length === 0) return { rollupsComputedAt: null, observationsFetchedAt: null };
    const params = { workspaceId, ap: accounts.map((a) => a.platform), aa: accounts.map((a) => a.accountId) };
    const scope = 'workspace_id = {workspaceId:String} AND has(arrayZip({ap:Array(String)}, {aa:Array(String)}), (toString(platform), account_id))';
    const [hourly, daily, observed] = await Promise.all([
      this.rows<{ t: string | null }>(`SELECT maxOrNull(computed_at) AS t FROM metric_rollups_hourly WHERE ${scope}`, params),
      this.rows<{ t: string | null }>(`SELECT maxOrNull(computed_at) AS t FROM metric_rollups_daily WHERE ${scope}`, params),
      this.rows<{ t: string | null }>(`SELECT maxOrNull(fetched_at) AS t FROM metric_observations WHERE ${scope}`, params),
    ]);
    const latest = (values: (string | null | undefined)[]): string | null => {
      const times = values.filter((v): v is string => typeof v === 'string').map((v) => Date.parse(v));
      return times.length === 0 ? null : new Date(Math.max(...times)).toISOString();
    };
    return {
      rollupsComputedAt: latest([hourly[0]?.t, daily[0]?.t]),
      observationsFetchedAt: latest([observed[0]?.t]),
    };
  }

  async changedSince(workspaceId: string, since?: string): Promise<ChangedWindow | null> {
    const [r] = await this.rows<{ from_ts: string; to_ts: string; n: number; max_ins: string; server_now: string }>(
      `SELECT min(period_start) AS from_ts, max(period_end) AS to_ts, count() AS n,
              max(inserted_at) AS max_ins, now64(3, 'UTC') AS server_now
       FROM metric_observations
       WHERE workspace_id = {workspaceId:String}${since === undefined ? '' : ` AND inserted_at > ${TS('since')}`}`,
      since === undefined ? { workspaceId } : { workspaceId, since }
    );
    if (!r || Number(r.n) === 0) return null;
    // Never move the watermark into the last WATERMARK_SAFETY_MS: rows inserted in the
    // same millisecond as the newest one we saw could still be arriving.
    const safe = new Date(Date.parse(r.server_now) - WATERMARK_SAFETY_MS).toISOString();
    const watermark = Date.parse(r.max_ins) < Date.parse(safe) ? new Date(Date.parse(r.max_ins)).toISOString() : safe;
    return {
      from: new Date(r.from_ts).toISOString(),
      to: new Date(r.to_ts).toISOString(),
      observationCount: Number(r.n),
      watermark: since !== undefined && Date.parse(watermark) < Date.parse(since) ? since : watermark,
    };
  }

  async listAccounts(workspaceId: string): Promise<AccountRef[]> {
    const rows = await this.rows<{ platform: AccountRef['platform']; account_id: string }>(
      `SELECT DISTINCT platform, account_id FROM (
         SELECT platform, account_id FROM metric_observations FINAL WHERE workspace_id = {workspaceId:String}
         UNION ALL
         SELECT platform, account_id FROM metric_campaign_map FINAL WHERE workspace_id = {workspaceId:String}
       )
       ORDER BY platform, account_id`,
      { workspaceId }
    );
    return rows.map((r) => ({ platform: r.platform, accountId: r.account_id }));
  }

  async upsertCampaignBindings(bindings: readonly CampaignBinding[]): Promise<void> {
    if (bindings.length === 0) return;
    const latest = new Map<string, CampaignBinding>();
    for (const b of bindings) latest.set(`${b.workspaceId}|${b.probaCampaignId}`, b);
    const now = this.clock.isoNow();
    await this.client.insert({
      table: 'metric_campaign_map',
      values: [...latest.values()].map((b) => ({
        workspace_id: b.workspaceId,
        proba_campaign_id: b.probaCampaignId,
        platform: b.platform,
        account_id: b.accountId,
        provider_campaign_id: b.providerCampaignId,
        source_event_id: b.sourceEventId,
        source_trace_id: b.sourceTraceId,
        updated_at: now,
      })),
      format: 'JSONEachRow',
    });
  }

  async resolveCampaignIds(workspaceId: string, ids: readonly string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const rows = await this.rows<{ proba_campaign_id: string; provider_campaign_id: string }>(
      `SELECT proba_campaign_id, provider_campaign_id FROM metric_campaign_map FINAL
       WHERE workspace_id = {workspaceId:String} AND proba_campaign_id IN {ids:Array(String)}`,
      { workspaceId, ids: [...ids] }
    );
    const mapped = new Map(rows.map((r) => [r.proba_campaign_id, r.provider_campaign_id]));
    const out: string[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      const resolved = mapped.get(id) ?? id;
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      out.push(resolved);
    }
    return out;
  }

  async resolveCampaignScope(workspaceId: string, id: string): Promise<{ workspaceId: string; campaignId: string } | undefined> {
    const exact = await this.rows<{ workspace_id: string; provider_campaign_id: string }>(
      `SELECT workspace_id, provider_campaign_id FROM metric_campaign_map FINAL
       WHERE workspace_id = {workspaceId:String} AND proba_campaign_id = {id:String}
       LIMIT 1`,
      { workspaceId, id }
    );
    if (exact[0]) return { workspaceId: exact[0].workspace_id, campaignId: exact[0].provider_campaign_id };
    if (workspaceId === 'seedbed') {
      const shared = await this.rows<{ workspace_id: string; provider_campaign_id: string }>(
        `SELECT workspace_id, provider_campaign_id FROM metric_campaign_map FINAL
         WHERE proba_campaign_id = {id:String}
         LIMIT 1`,
        { id }
      );
      if (shared[0]) return { workspaceId: shared[0].workspace_id, campaignId: shared[0].provider_campaign_id };
    }
    return undefined;
  }

  async listObservationWorkspaces(): Promise<string[]> {
    const rows = await this.rows<{ workspace_id: string }>('SELECT DISTINCT workspace_id FROM metric_observations');
    return rows.map((r) => r.workspace_id).filter((w) => w.length > 0);
  }

  async ping(): Promise<void> {
    const result = await this.client.ping();
    if (!result.success) throw result.error;
  }

  async close(): Promise<void> {
    if (this.ownsClient) await this.client.close();
  }

  private key(o: MetricObservation): string {
    return [o.platform, o.accountId, o.campaignId, o.adsetId ?? '', o.adId ?? '', o.granularity, o.periodStart].join('|');
  }

  private async rows<T>(query: string, params?: Record<string, unknown>): Promise<T[]> {
    const rs = await this.client.query({ query, query_params: params, format: 'JSONEachRow' });
    return rs.json<T>();
  }
}
