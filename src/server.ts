import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { DATA_SCOPE } from "./auth.js";
import type { YouTubeClient } from "./client.js";
import { CredentialMissingError, ScopeError, UnsupportedQueryError } from "./errors.js";
import {
  addDays,
  alignToAge,
  daysBetween,
  pacificDate,
  round,
  stripNulls,
  toObjects,
  type DailyPoint,
} from "./shape.js";

export const SERVER_NAME = "yt-analytics-mcp";
export const SERVER_VERSION = "0.2.0";

const json = (data: unknown) => ({
  content: [
    { type: "text" as const, text: JSON.stringify(stripNulls(data), null, 2) },
  ],
});

const errorResult = (message: string) => ({
  content: [{ type: "text" as const, text: message }],
  isError: true,
});

/**
 * Build a complete MCP tool annotation set.
 *
 * Every tool in this server is a read. There is no write path in the client at
 * all, so the annotations are uniform — which is exactly why they are stated
 * explicitly rather than left to defaults. `destructiveHint` defaults to *true*
 * in the MCP schema; a client that sees it unset renders a delete-grade consent
 * prompt for a tool that only reads a view count. `openWorldHint` is true
 * because YouTube's numbers change without this server doing anything.
 *
 * The one hint worth arguing about is `idempotentHint`. The spec ignores it on
 * reads, so setting it true is documentation rather than behaviour; it is set
 * anyway so no hint on any tool reads as "nobody considered it".
 */
export function buildAnnotations(
  title: string,
  overrides: Partial<ToolAnnotations> = {},
): ToolAnnotations {
  return {
    title,
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
    ...overrides,
  };
}

/**
 * Characters a video ID may contain.
 *
 * Narrower than "any string" on purpose. Video IDs land in the `filters`
 * parameter, whose grammar separates clauses with `;` and values with `,` — so
 * an unfiltered ID could append a filter clause the caller never asked for and
 * silently change what the report covers. Restricting to the documented ID
 * alphabet closes that off at the tool boundary. Length is bounded loosely
 * rather than pinned to 11 so a future ID format does not break the server.
 */
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{1,24}$/;

export function assertVideoId(id: string): string {
  const trimmed = id.trim();
  if (!VIDEO_ID_RE.test(trimmed)) {
    throw new Error(
      `"${id}" is not a valid YouTube video ID. Expected the 11-character ID from ` +
        "a watch URL (the part after v=), containing only letters, digits, '-' and " +
        "'_'. Do not pass a URL, a title, or a comma-separated list here.",
    );
  }
  return trimmed;
}

/**
 * Reject anything but a single video ID for the audience-retention report.
 *
 * Google's docs say the retention report's `video` filter takes one ID only,
 * and the API does *not* enforce it: a live check on 2026-08-07 passing two real
 * owned video IDs returned HTTP 200 with the first video's retention curve and
 * no indication the second was dropped. A caller who assumed they were getting
 * a blended curve would get one episode's numbers labelled as two. The tool
 * boundary is the only place that can catch it, so it does.
 */
export function assertSingleVideoId(id: string): string {
  if (id.includes(",")) {
    throw new Error(
      "yt_audience_retention accepts exactly one video ID. The API silently " +
        "ignores every ID after the first and returns only that video's curve, so " +
        "a list here would produce numbers for one video labelled as several. " +
        "Call this tool once per video.",
    );
  }
  return assertVideoId(id);
}

/** Yesterday in UTC, the newest day YouTube Analytics reliably has data for. */
export function defaultEndDate(now: Date = new Date()): string {
  return new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10);
}

/**
 * The newest report day that should be fully processed, in Pacific time.
 *
 * Google documents 48 to 72 hours of processing latency. A day ends at the next
 * midnight, so 72 hours after that is the start of the fourth day following it.
 */
export function settledThrough(now: Date = new Date()): string {
  return addDays(pacificDate(now), -4);
}

const NO_ROWS_NOTE =
  "YouTube returned no rows. That means no reportable data, not a measured zero: the " +
  "window may be too recent, may predate the content, or may have too little traffic " +
  "for YouTube to report.";

/**
 * Caveats a caller needs before reading a report's gaps as zeros.
 *
 * The API marks neither case: recent days are left out of the response (or
 * come back as 0), and an empty report is just a missing `rows` field.
 */
export function dataNotes(
  endDate: string,
  rowCount: number,
  now: Date = new Date(),
): string[] | undefined {
  const notes: string[] = [];
  const settled = settledThrough(now);
  if (endDate > settled) {
    notes.push(
      `Days after ${settled} may be missing, partial, or 0 here because YouTube Analytics ` +
        "runs 48-72 hours behind. Do not read that as a drop. For a settled number, end " +
        `the range on or before ${settled}.`,
    );
  }
  if (rowCount === 0) {
    notes.push(NO_ROWS_NOTE);
  }
  return notes.length ? notes : undefined;
}

/** Playlist IDs go into `filters` too, so they get the same alphabet as video IDs. */
const PLAYLIST_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function assertPlaylistId(id: string): string {
  const trimmed = id.trim();
  if (!PLAYLIST_ID_RE.test(trimmed)) {
    throw new Error(
      `"${id}" is not a valid YouTube playlist ID. Expected one ID (the part after list= ` +
        "in a playlist URL), containing only letters, digits, '-' and '_'.",
    );
  }
  return trimmed;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function assertDate(label: string, value: string): string {
  if (!DATE_RE.test(value)) {
    throw new Error(
      `${label} must be a date in YYYY-MM-DD form, got "${value}". The API rejects ` +
        "anything else (confirmed: startDate=07-06-2026 returns HTTP 400).",
    );
  }
  return value;
}

/** The last calendar day of the month containing `date`, as YYYY-MM-DD. */
function lastDayOfMonth(date: string): string {
  const [y, m] = date.split("-").map(Number);
  // Day 0 of the next month is the last day of this one.
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

/**
 * A `month`-grouped report must span whole months.
 *
 * Google answers a misaligned range with "Date range (2026-07-06) in field
 * parameters.start-date does not align to chosen dimension" (verified live),
 * which tells the caller what is wrong but not what to pass instead.
 */
export function assertMonthAligned(startDate: string, endDate: string): void {
  if (!startDate.endsWith("-01")) {
    throw new Error(
      `group_by='month' needs start_date to be the first of a month, got "${startDate}". ` +
        `Try "${startDate.slice(0, 7)}-01".`,
    );
  }
  // Callers may express the last month either as its last day (the natural
  // "whole months" reading) or as its first day (the form the API wants).
  const endMonth = Number(endDate.slice(5, 7));
  if (endMonth < 1 || endMonth > 12) {
    throw new Error(`group_by='month' needs a valid month in end_date, got "${endDate}".`);
  }
  const expected = lastDayOfMonth(endDate);
  if (endDate !== expected && !endDate.endsWith("-01")) {
    throw new Error(
      `group_by='month' needs end_date to be the first or last day of a month, got "${endDate}". ` +
        `Try "${expected}".`,
    );
  }
}

/**
 * The end date to actually send for a `month` report.
 *
 * Verified live 2026-11-10: the API rejects a month report whose endDate is the
 * month's LAST day ("Date range (2026-10-31) in field parameters.end-date does
 * not align to chosen date dimension") and accepts the FIRST day of the final
 * month (2026-10-01 returns October in full). The tool keeps accepting a
 * last-day end_date and snaps it here, so callers can still think in whole
 * months.
 */
export function monthEndForApi(endDate: string): string {
  return `${endDate.slice(0, 7)}-01`;
}

/**
 * Metrics valid on the channel-level, geography, and per-video reports.
 *
 * This exact list was accepted with HTTP 200 on all four of those report shapes
 * (no dimension, `day`, `country`, `video`) on 2026-08-07. Enumerated rather
 * than passed through as free text so an invalid combination is a schema error
 * the agent can read, not a 400 from Google saying only "the query is not
 * supported".
 *
 * Notably absent, and absent on purpose: `impressions`, `impressionsCtr`, and
 * `uniqueViewers`. All three exist in YouTube Studio and none exists in this
 * API — each returns `Unknown identifier ... given in field parameters.metrics`
 * (verified live). See the README's Limitations section.
 */
export const CORE_METRICS = [
  "views",
  "engagedViews",
  "estimatedMinutesWatched",
  "averageViewDuration",
  "averageViewPercentage",
  "subscribersGained",
  "subscribersLost",
  "likes",
  "comments",
  "shares",
] as const;

/**
 * Metrics the video traffic-source report (`insightTrafficSourceType`) supports.
 *
 * Narrower than CORE_METRICS: per the YouTube Analytics API v2 Channel Reports
 * table (Video reports → Traffic sources), this report supports exactly
 * `engagedViews`, `views`, and `estimatedMinutesWatched` (`engagedViews` was
 * added alongside `views` in all reports on 2025-04-30 per the API revision
 * history).
 */
export const TRAFFIC_METRICS = [
  "views",
  "engagedViews",
  "estimatedMinutesWatched",
] as const;

/** Metrics the audience-retention report supports. */
export const RETENTION_METRICS = [
  "audienceWatchRatio",
  "relativeRetentionPerformance",
] as const;

/**
 * Metrics the playlist reports support.
 *
 * `views` and `estimatedMinutesWatched` are accepted alongside the playlist-
 * specific ones; `subscribersGained` is not (HTTP 400, verified live), which is
 * why this is its own list rather than CORE_METRICS plus extras.
 */
export const PLAYLIST_METRICS = [
  "playlistViews",
  "playlistEstimatedMinutesWatched",
  "playlistStarts",
  "viewsPerPlaylistStart",
  "averageTimeInPlaylist",
  "playlistSaves",
  "views",
  "estimatedMinutesWatched",
] as const;

/**
 * Metrics the top-videos report can be sorted by: the "Sorting options" row of
 * its table in Google's Channel Reports reference, less the revenue and YouTube
 * Premium metrics this server does not offer. Every other core metric can be
 * returned per video, but is not a documented sort.
 */
export const TOP_VIDEO_SORTS = [
  "views",
  "estimatedMinutesWatched",
  "subscribersGained",
  "subscribersLost",
] as const;

/** The same row for the top-playlists report. */
export const TOP_PLAYLIST_SORTS = [
  "playlistViews",
  "playlistEstimatedMinutesWatched",
  "playlistStarts",
] as const;

export interface TitleResolution {
  titles: Map<string, string>;
  published: Map<string, string>;
  note?: string;
}

const NO_TITLES: TitleResolution = {
  titles: new Map(),
  published: new Map(),
};

/**
 * Look up titles and publish dates for a set of video IDs, or don't.
 *
 * Three outcomes, and the difference between them is the point:
 *   - `wanted === false` — no Data API call is made at all, so no quota is spent.
 *   - the credential lacks youtube.readonly — no call is made either, and the
 *     caller gets IDs plus a note instead of a 403 that kills the whole report.
 *   - otherwise — exactly one `videos.list` call per 50 IDs, 1 quota unit each.
 *
 * The "no call" legs are the ones worth testing: a title lookup that fires when
 * the caller opted out is a silent quota leak.
 */
export async function resolveTitles(
  client: YouTubeClient,
  ids: string[],
  wanted: boolean,
  hasDataScope: boolean,
): Promise<TitleResolution> {
  if (!wanted || ids.length === 0) return NO_TITLES;
  if (!hasDataScope) {
    return {
      titles: new Map(),
      published: new Map(),
      note:
        `Video titles were not resolved: the saved credential lacks the ${DATA_SCOPE} ` +
        "scope. Re-mint the credential with that scope added, or pass " +
        "resolve_titles=false to stop asking.",
    };
  }
  const res = await client.listVideos(ids);
  const titles = new Map<string, string>();
  const published = new Map<string, string>();
  for (const item of res.items ?? []) {
    if (!item.id) continue;
    if (item.snippet?.title) titles.set(item.id, item.snippet.title);
    if (item.snippet?.publishedAt) published.set(item.id, item.snippet.publishedAt);
  }
  return { titles, published };
}

/** Quota sentence appended to every tool description that can hit the Data API. */
const TITLE_QUOTA_NOTE =
  "Setting resolve_titles=true spends 1 YouTube Data API quota unit per 50 videos " +
  "(default daily budget: 10,000 units); the Analytics query itself does not draw " +
  "on that budget. Pass resolve_titles=false to return bare video IDs and spend none.";

/** How the default credential location is shown in setup errors. */
const DEFAULT_CREDENTIAL_DISPLAY = "~/.config/gws/youtube_credentials.json";

/**
 * Make every tool registered after this refuse arguments it does not declare.
 *
 * The SDK turns a raw shape into an object schema that drops unknown keys, so a
 * mistyped filter returned an unfiltered answer with nothing to show for it. A
 * strict schema also advertises `additionalProperties: false`. Validation runs
 * before the handler, so nothing is sent to Google.
 */
function refuseUnknownArguments(server: McpServer): void {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  server.registerTool = ((name: string, config: { inputSchema?: unknown }, handler: unknown) => {
    const shape = config.inputSchema;
    // Already a schema, or none: every tool in this server passes a raw shape.
    if (!shape || shape instanceof z.ZodType) return register(name, config, handler);
    const valid = Object.keys(shape);
    const inputSchema = z.strictObject(shape as z.ZodRawShape, {
      error: (issue) =>
        issue.code === "unrecognized_keys"
          ? `Unknown argument${issue.keys.length > 1 ? "s" : ""}: ${issue.keys.join(", ")}. ` +
            (valid.length ? `Valid arguments: ${valid.join(", ")}.` : "This tool takes no arguments.")
          : undefined,
    });
    return register(name, { ...config, inputSchema }, handler);
  }) as McpServer["registerTool"];
}

export interface ServerOptions {
  /** Opt-in local agent feedback (stdio only). Runs before any tool registers; see agent-feedback.ts. */
  beforeRegistration?: (server: McpServer) => void;
}

export function createServer(
  client: YouTubeClient | null,
  hasDataScope = false,
  credentialPath: string = DEFAULT_CREDENTIAL_DISPLAY,
  options: ServerOptions = {},
): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  // First, so it sees the final shape: with agent feedback on, that includes
  // `intent` on every tool, and send_feedback itself.
  refuseUnknownArguments(server);
  // Before any registration, so every tool gains `intent`.
  options.beforeRegistration?.(server);

  /** Resolve the client or raise a per-tool setup error if none is configured. */
  function need(): YouTubeClient {
    if (!client) {
      // Name the path the server actually looked at. When
      // YT_ANALYTICS_CREDENTIALS_PATH is set, pointing at the default instead
      // sends the user to fix a file the server never read.
      throw new CredentialMissingError(credentialPath);
    }
    return client;
  }

  /**
   * Wrap a handler so any thrown error — missing credential, auth, scope, quota,
   * bad input — comes back as a readable `isError` result instead of a
   * protocol-level failure the agent cannot inspect.
   */
  function guard<A>(fn: (args: A) => Promise<ReturnType<typeof json>>) {
    return async (args: A) => {
      try {
        return await fn(args);
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    };
  }

  const startDateArg = z
    .string()
    .describe("Start date, YYYY-MM-DD, inclusive. Report days are Pacific time, whatever the channel's timezone.");
  const endDateArg = z
    .string()
    .describe(
      "End date, YYYY-MM-DD, inclusive (Pacific time). YouTube Analytics lags 2-3 days, so " +
        "the last few days before today come back missing or 0. That is unprocessed data, " +
        "not a drop in views.",
    );
  const resolveTitlesArg = z
    .boolean()
    .optional()
    .default(true)
    .describe(
      "Look up each video's title so the result is readable. " + TITLE_QUOTA_NOTE,
    );

  // --- yt_channel_info ---

  server.registerTool(
    "yt_channel_info",
    {
      title: "Identify the channel behind the credential",
      description:
        "Show which YouTube channel this server's OAuth credential owns, with its " +
        "public subscriber, view, and video counts. This is the entry point: every " +
        "other tool reports on this channel and only this channel, so start here to " +
        "confirm you are looking at the right account. Costs 1 YouTube Data API " +
        "quota unit and needs the youtube.readonly scope; without it, the response " +
        "says so instead.",
      inputSchema: {},
      annotations: buildAnnotations("Identify the channel behind the credential"),
    },
    guard(async () => {
      const c = need();
      try {
        const data = await c.myChannel();
        const ch = data.items?.[0];
        if (!ch) {
          return json({
            note:
              "The credential authenticated but Google returned no channel for it. " +
              "The Google account may not have a YouTube channel, or may be a " +
              "brand-account manager rather than the channel owner.",
          });
        }
        return json({
          channelId: ch.id,
          title: ch.snippet?.title,
          handle: ch.snippet?.customUrl,
          createdAt: ch.snippet?.publishedAt,
          subscribers: Number(ch.statistics?.subscriberCount ?? 0),
          totalViews: Number(ch.statistics?.viewCount ?? 0),
          videoCount: Number(ch.statistics?.videoCount ?? 0),
          note:
            "Every tool in this server reads channel==MINE — this channel. It cannot " +
            "be pointed at another channel by any tool input.",
        });
      } catch (err) {
        // A missing Data scope is not a failure of the server, only of this one
        // lookup. Report what the credential *can* do rather than a bare 403.
        if (err instanceof ScopeError) {
          return json({
            channelId: null,
            note:
              "Channel identity needs the youtube.readonly scope, which this " +
              "credential does not have. Google's docs also require that scope for " +
              "every Analytics report, so the other tools may be refused. Re-mint the " +
              "credential with yt-analytics.readonly and youtube.readonly.",
          });
        }
        throw err;
      }
    }),
  );

  // --- yt_channel_overview ---

  server.registerTool(
    "yt_channel_overview",
    {
      title: "Channel performance over a date range",
      description:
        "Owner-side channel totals for a date range: views, watch time, average view " +
        "duration and percentage, subscribers gained and lost, likes, comments, and " +
        "shares. Pass group_by='day' or 'month' for a time series instead of a single " +
        "total row. This is the 'how is the channel doing' tool — start with it, then " +
        "drill into traffic sources or individual videos.",
      inputSchema: {
        start_date: startDateArg,
        end_date: endDateArg.describe(
          "End date, YYYY-MM-DD, inclusive for day or ungrouped reports. " +
          "For month grouping, the first or last day selects that entire calendar month's bucket; " +
          "recent data may be incomplete.",
        ),
        metrics: z
          .array(z.enum(CORE_METRICS))
          .optional()
          .default([
            "views",
            "estimatedMinutesWatched",
            "averageViewDuration",
            "subscribersGained",
            "subscribersLost",
          ])
          .describe("Which metrics to return. Fewer metrics, smaller response."),
        group_by: z
          .enum(["none", "day", "month"])
          .optional()
          .default("none")
          .describe(
            "'none' returns one summary row for the whole range. 'day' or 'month' " +
              "returns a time series — a 90-day range at 'day' is 90 rows, so keep " +
              "ranges short or use 'month'. 'month' requires start_date to be the " +
              "1st of a month and end_date to be a month's last day (or its 1st); " +
              "either date selects that calendar month's bucket. The server sends the API " +
              "the 1st of the final month, which is the form it accepts.",
          ),
      },
      annotations: buildAnnotations("Channel performance over a date range"),
    },
    guard(async ({ start_date, end_date, metrics, group_by }) => {
      assertDate("start_date", start_date);
      assertDate("end_date", end_date);
      // Google rejects a month-grouped report whose range does not sit on month
      // boundaries, with "Date range (...) does not align to chosen dimension".
      // Catching it here names the actual fix.
      if (group_by === "month") assertMonthAligned(start_date, end_date);
      const dimensions = group_by === "none" ? undefined : [group_by];
      const res = await need().report({
        startDate: start_date,
        endDate: group_by === "month" ? monthEndForApi(end_date) : end_date,
        metrics: [...metrics],
        dimensions,
        sort: dimensions ? group_by : undefined,
      });
      const rows = toObjects(res);
      return json({
        window: { startDate: start_date, endDate: end_date },
        ...(group_by === "month" ? {
          monthBuckets: {
            firstMonth: start_date.slice(0, 7),
            lastMonth: end_date.slice(0, 7),
            lastMonthEnds: lastDayOfMonth(end_date),
            note: "The window records the requested dates. Each monthly row represents its calendar month; lastMonthEnds is the calendar boundary, not a data cutoff. The final month may be incomplete and the data cutoff is not provided.",
          },
        } : {}),
        groupBy: group_by,
        rowCount: rows.length,
        dataNotes: dataNotes(
          group_by === "month" ? lastDayOfMonth(end_date) : end_date,
          rows.length,
        ),
        rows,
      });
    }),
  );

  // --- yt_traffic_sources ---

  server.registerTool(
    "yt_traffic_sources",
    {
      title: "Where views came from",
      description:
        "Break views, engaged views, and watch time down by how viewers arrived: YouTube search, " +
        "suggested/related video, channel page, playlist, external sites, " +
        "notifications, subscriptions feed, Shorts feed, end screens, and so on. The " +
        "single most useful diagnostic for 'why did this take off' or 'why did it " +
        "flatline'. Optionally scope it to one video. Source names come back as the " +
        "API's own constants (YT_SEARCH, RELATED_VIDEO, EXT_URL, SHORTS, SUBSCRIBER, " +
        "PLAYLIST, NOTIFICATION, END_SCREEN, NO_LINK_OTHER, and others).",
      inputSchema: {
        start_date: startDateArg,
        end_date: endDateArg,
        video_id: z
          .string()
          .optional()
          .describe("Optional: restrict to a single video's traffic instead of the whole channel."),
        metrics: z
          .array(z.enum(TRAFFIC_METRICS))
          .optional()
          .default(["views", "estimatedMinutesWatched"])
          .describe(
            "The traffic-source report supports only views, engagedViews, and estimatedMinutesWatched.",
          ),
      },
      annotations: buildAnnotations("Where views came from"),
    },
    guard(async ({ start_date, end_date, video_id, metrics }) => {
      assertDate("start_date", start_date);
      assertDate("end_date", end_date);
      const filters = video_id ? [`video==${assertVideoId(video_id)}`] : undefined;
      const res = await need().report({
        startDate: start_date,
        endDate: end_date,
        metrics: [...new Set([...metrics, "views"])],
        dimensions: ["insightTrafficSourceType"],
        filters,
        sort: "-views",
      });
      const rows = toObjects(res);
      const totalViews = rows.reduce((s, r) => s + Number(r.views ?? 0), 0);
      return json({
        window: { startDate: start_date, endDate: end_date },
        scope: video_id ? { videoId: video_id } : { scope: "channel" },
        totalViews,
        rowCount: rows.length,
        dataNotes: dataNotes(end_date, rows.length),
        // shareOfViews and totalViews are this server's arithmetic over the
        // API's own `views`, which is returned unchanged on every row beside it.
        computedFields: ["shareOfViews", "totalViews"],
        rows: rows.map((r) => ({
          ...r,
          shareOfViews:
            totalViews > 0 ? round(Number(r.views ?? 0) / totalViews, 4) : 0,
        })),
      });
    }),
  );

  // --- yt_top_videos ---

  server.registerTool(
    "yt_top_videos",
    {
      title: "Top videos by a metric",
      description:
        "Rank the channel's videos over a date range by views, watch time, or " +
        "subscribers gained or lost. Use this to find which videos to look " +
        "at more closely — the IDs it returns feed yt_audience_retention, " +
        "yt_traffic_sources, and yt_episode_race. max_results is capped at 200 by the " +
        "API. " +
        TITLE_QUOTA_NOTE,
      inputSchema: {
        start_date: startDateArg,
        end_date: endDateArg,
        sort_by: z
          .enum(TOP_VIDEO_SORTS)
          .optional()
          .default("views")
          .describe(
            "Metric to rank by, highest first. YouTube sorts this report only by these; other " +
              "metrics can be returned per video with `metrics`, but not ranked channel-wide.",
          ),
        metrics: z
          .array(z.enum(CORE_METRICS))
          .optional()
          .default([
            "views",
            "estimatedMinutesWatched",
            "averageViewDuration",
            "averageViewPercentage",
          ])
          .describe("Metrics to return per video."),
        max_results: z
          .number()
          .int()
          .optional()
          .default(10)
          .describe("How many videos to return, 1-200. Keep it low; rows cost tokens."),
        resolve_titles: resolveTitlesArg,
      },
      annotations: buildAnnotations("Top videos by a metric"),
    },
    guard(async ({ start_date, end_date, sort_by, metrics, max_results, resolve_titles }) => {
      assertDate("start_date", start_date);
      assertDate("end_date", end_date);
      const capped = Math.min(Math.max(1, max_results), 200);
      // The metric being sorted on has to be requested, or the API rejects the
      // query. Merging here rather than trusting the caller keeps the tool from
      // failing on an easy mistake.
      const requested = [...new Set([...metrics, sort_by])];
      const res = await need().report({
        startDate: start_date,
        endDate: end_date,
        metrics: requested,
        dimensions: ["video"],
        // A video-dimension report without a sort returns HTTP 400 "The query is
        // not supported" (verified live 2026-08-07), so this is never optional.
        sort: `-${sort_by}`,
        maxResults: capped,
      });
      const rows = toObjects(res);
      const ids = rows.map((r) => String(r.video)).filter(Boolean);
      const resolved = await resolveTitles(need(), ids, resolve_titles, hasDataScope);
      return json({
        window: { startDate: start_date, endDate: end_date },
        sortedBy: sort_by,
        rowCount: rows.length,
        dataNotes: dataNotes(end_date, rows.length),
        note: resolved.note,
        videos: rows.map((r) => ({
          videoId: r.video,
          title: resolved.titles.get(String(r.video)),
          ...Object.fromEntries(Object.entries(r).filter(([k]) => k !== "video")),
        })),
      });
    }),
  );

  // --- yt_video_performance ---

  server.registerTool(
    "yt_video_performance",
    {
      title: "Performance of specific videos",
      description:
        "Metrics for one or more named videos over a date range — the counterpart to " +
        "yt_top_videos when you already know which videos you care about. Returns one " +
        "row per video. Note that the window is a reporting window, not the video's " +
        "lifetime: a range of the last 30 days shows the last 30 days of a video " +
        "published two years ago. " +
        TITLE_QUOTA_NOTE,
      inputSchema: {
        video_ids: z
          .array(z.string())
          .min(1)
          .describe("YouTube video IDs (the part after v= in a watch URL), 1 or more."),
        start_date: startDateArg,
        end_date: endDateArg,
        metrics: z
          .array(z.enum(CORE_METRICS))
          .optional()
          .default([
            "views",
            "estimatedMinutesWatched",
            "averageViewDuration",
            "averageViewPercentage",
            "likes",
            "comments",
          ])
          .describe("Metrics to return per video."),
        resolve_titles: resolveTitlesArg,
      },
      annotations: buildAnnotations("Performance of specific videos"),
    },
    guard(async ({ video_ids, start_date, end_date, metrics, resolve_titles }) => {
      assertDate("start_date", start_date);
      assertDate("end_date", end_date);
      const ids = video_ids.map(assertVideoId);
      const res = await need().report({
        startDate: start_date,
        endDate: end_date,
        metrics: [...new Set([...metrics, "views"])],
        dimensions: ["video"],
        filters: [`video==${ids.join(",")}`],
        sort: "-views",
      });
      const rows = toObjects(res);
      const resolved = await resolveTitles(need(), ids, resolve_titles, hasDataScope);
      const returned = new Set(rows.map((r) => String(r.video)));
      const missing = ids.filter((id) => !returned.has(id));
      return json({
        window: { startDate: start_date, endDate: end_date },
        requested: ids.length,
        rowCount: rows.length,
        // A video with no activity in the window is simply absent from `rows`.
        // Saying so beats letting the caller conclude the ID was wrong.
        noDataInWindow: missing.length ? missing : undefined,
        dataNotes: dataNotes(end_date, rows.length),
        note: resolved.note,
        videos: rows.map((r) => ({
          videoId: r.video,
          title: resolved.titles.get(String(r.video)),
          ...Object.fromEntries(Object.entries(r).filter(([k]) => k !== "video")),
        })),
      });
    }),
  );

  // --- yt_audience_retention ---

  server.registerTool(
    "yt_audience_retention",
    {
      title: "Audience retention curve for one video",
      description:
        "The retention curve for a single video: at each 1% slice of its runtime, " +
        "what fraction of viewers were still watching (audienceWatchRatio) and how " +
        "that compares with similar YouTube videos of similar length " +
        "(relativeRetentionPerformance, 0-1 where 0.5 is median). This is where you " +
        "find the drop-off — the intro that loses people, the mid-roll dip. Exactly " +
        "one video ID: the API accepts a list but silently reports only the first, so " +
        "this tool rejects lists rather than mislabel the result.",
      inputSchema: {
        video_id: z
          .string()
          .describe("A single YouTube video ID. Lists are rejected — call once per video."),
        start_date: startDateArg,
        end_date: endDateArg,
        metrics: z
          .array(z.enum(RETENTION_METRICS))
          .optional()
          .default(["audienceWatchRatio", "relativeRetentionPerformance"])
          .describe("Retention metrics to return."),
        sample_every: z
          .number()
          .int()
          .optional()
          .default(5)
          .describe(
            "Return every Nth point of the curve to keep the response small. The API " +
              "returns ~100 points (one per 1% of runtime); the default of 5 gives ~20. " +
              "Pass 1 for the full curve.",
          ),
      },
      annotations: buildAnnotations("Audience retention curve for one video"),
    },
    guard(async ({ video_id, start_date, end_date, metrics, sample_every }) => {
      assertDate("start_date", start_date);
      assertDate("end_date", end_date);
      const id = assertSingleVideoId(video_id);
      const step = Math.max(1, sample_every);
      const res = await need().report({
        startDate: start_date,
        endDate: end_date,
        metrics: [...metrics],
        dimensions: ["elapsedVideoTimeRatio"],
        filters: [`video==${id}`],
      });
      const all = toObjects(res);
      const sampled = all.filter((_, i) => i % step === 0);
      return json({
        videoId: id,
        window: { startDate: start_date, endDate: end_date },
        pointsAvailable: all.length,
        sampleEvery: step,
        pointsReturned: sampled.length,
        // The empty case has its own, more specific note below.
        dataNotes: dataNotes(end_date, Math.max(1, all.length)),
        note:
          all.length === 0
            ? "No retention data. YouTube withholds the retention report for videos " +
              "below a watch-time threshold, and returns nothing for a video with no " +
              "views in the window."
            : "elapsedVideoTimeRatio is the fraction of the video elapsed (0.01 = 1%). " +
              "audienceWatchRatio above 1.0 at the start reflects viewers rewatching " +
              "that segment.",
        curve: sampled,
      });
    }),
  );

  // --- yt_geography ---

  server.registerTool(
    "yt_geography",
    {
      title: "Views by country",
      description:
        "Break views and watch time down by viewer country, ranked. Countries come " +
        "back as ISO 3166-1 alpha-2 codes (US, GB, IN). Optionally scope to a single " +
        "video. Useful for deciding where an audience actually is before making " +
        "scheduling, language, or sponsorship calls.",
      inputSchema: {
        start_date: startDateArg,
        end_date: endDateArg,
        video_id: z
          .string()
          .optional()
          .describe("Optional: restrict to one video instead of the whole channel."),
        metrics: z
          .array(z.enum(CORE_METRICS))
          .optional()
          .default(["views", "estimatedMinutesWatched", "averageViewDuration"])
          .describe("Metrics to return per country."),
        max_results: z
          .number()
          .int()
          .optional()
          .default(15)
          .describe(
            "How many countries to list, ranked by views. 1-200. totalViews and " +
              "shareOfViews always cover every country YouTube returned, not just these.",
          ),
      },
      annotations: buildAnnotations("Views by country"),
    },
    guard(async ({ start_date, end_date, video_id, metrics, max_results }) => {
      assertDate("start_date", start_date);
      assertDate("end_date", end_date);
      const capped = Math.min(Math.max(1, max_results), 200);
      const filters = video_id ? [`video==${assertVideoId(video_id)}`] : undefined;
      const res = await need().report({
        startDate: start_date,
        endDate: end_date,
        metrics: [...new Set([...metrics, "views"])],
        dimensions: ["country"],
        filters,
        sort: "-views",
        // No maxResults: the shares below need every country in the denominator.
        // Google documents no row cap on the country report (~250 codes at most), so the
        // caller's limit is applied after the total is taken.
      });
      const all = toObjects(res);
      const totalViews = all.reduce((s, r) => s + Number(r.views ?? 0), 0);
      const rows = all.slice(0, capped);
      return json({
        window: { startDate: start_date, endDate: end_date },
        scope: video_id ? { videoId: video_id } : { scope: "channel" },
        totalViews,
        countriesReported: all.length,
        rowCount: rows.length,
        dataNotes: dataNotes(end_date, all.length),
        howToRead:
          "totalViews is the sum over all countriesReported, and shareOfViews is out of that. " +
          "It can be lower than the channel's views, because YouTube leaves out countries " +
          "below a reporting threshold. ZZ means YouTube could not identify the country.",
        // countriesReported, shareOfViews and totalViews are this server's arithmetic over the
        // API's own `views`, which is returned unchanged on every row beside it.
        computedFields: ["shareOfViews", "totalViews", "countriesReported"],
        rows: rows.map((r) => ({
          ...r,
          shareOfViews:
            totalViews > 0 ? round(Number(r.views ?? 0) / totalViews, 4) : 0,
        })),
      });
    }),
  );

  // --- yt_playlist_performance ---

  server.registerTool(
    "yt_playlist_performance",
    {
      title: "Playlist and podcast-series performance",
      description:
        "How your playlists perform as playlists, not just as bags of videos. A " +
        "YouTube podcast IS a playlist, so this is the series-level view: " +
        "playlistStarts (how often someone began the series), viewsPerPlaylistStart " +
        "(how many episodes they watched before leaving — the binge metric), " +
        "averageTimeInPlaylist, playlistSaves, and playlist-scoped views and watch " +
        "time. Start with group_by='playlist' to rank series and get their IDs, then " +
        "pass one as playlist_id with group_by='day' for that series' trend or 'none' " +
        "for its total.",
      inputSchema: {
        start_date: startDateArg,
        end_date: endDateArg,
        group_by: z
          .enum(["playlist", "day", "none"])
          .optional()
          .default("playlist")
          .describe(
            "'playlist' returns one row per playlist, ranked. 'day' returns a daily trend " +
              "and 'none' a single total, both for the playlist in playlist_id.",
          ),
        playlist_id: z
          .string()
          .optional()
          .describe(
            "One playlist ID (the part after list= in its URL). Google documents this as " +
              "required for group_by='day' and 'none'. Optional with 'playlist'.",
          ),
        metrics: z
          .array(z.enum(PLAYLIST_METRICS))
          .optional()
          .default([
            "playlistViews",
            "playlistEstimatedMinutesWatched",
            "playlistStarts",
            "viewsPerPlaylistStart",
            "averageTimeInPlaylist",
            "playlistSaves",
          ])
          .describe(
            "Playlist metrics to return. subscribersGained and other channel metrics " +
              "are not valid on playlist reports and are not offered here.",
          ),
        sort_by: z
          .enum(TOP_PLAYLIST_SORTS)
          .optional()
          .default("playlistViews")
          .describe("Metric to rank playlists by, highest first. Used only when group_by='playlist'."),
        max_results: z
          .number()
          .int()
          .optional()
          .default(15)
          .describe("How many playlists to return when group_by='playlist'. 1-200."),
      },
      annotations: buildAnnotations("Playlist and podcast-series performance"),
    },
    guard(async ({ start_date, end_date, group_by, playlist_id, metrics, sort_by, max_results }) => {
      assertDate("start_date", start_date);
      assertDate("end_date", end_date);
      const requested =
        group_by === "playlist" ? [...new Set([...metrics, sort_by])] : [...metrics];
      const filters =
        playlist_id === undefined ? undefined : [`playlist==${assertPlaylistId(playlist_id)}`];
      const query = need().report({
        startDate: start_date,
        endDate: end_date,
        metrics: requested,
        dimensions: group_by === "none" ? undefined : [group_by],
        filters,
        // A playlist-dimension report without a sort is HTTP 400 "The query is
        // not supported" (verified live 2026-08-07), same rule as the video
        // dimension. `day` sorts ascending so the trend reads left to right.
        sort:
          group_by === "playlist" ? `-${sort_by}` : group_by === "day" ? "day" : undefined,
        maxResults:
          group_by === "playlist" ? Math.min(Math.max(1, max_results), 200) : undefined,
      });
      const res = await query.catch((err: unknown) => {
        // Google's reference requires a playlist filter on the total and daily
        // playlist reports. Its 400 does not say so; name the missing argument.
        if (err instanceof UnsupportedQueryError && group_by !== "playlist" && !filters) {
          throw new Error(
            `group_by='${group_by}' needs playlist_id: YouTube reports playlist totals and ` +
              "trends for one playlist at a time. Call this tool with group_by='playlist' to " +
              "list playlist IDs, then retry with one of them.",
          );
        }
        throw err;
      });
      const rows = toObjects(res);
      return json({
        window: { startDate: start_date, endDate: end_date },
        playlistId: playlist_id?.trim(),
        groupBy: group_by,
        rowCount: rows.length,
        dataNotes: dataNotes(end_date, rows.length),
        // Unit of averageTimeInPlaylist: Google's metrics reference says minutes,
        // but a live row from this API (2026-08-07: 19 views, 5 starts, 3.8 views
        // per start, value 782) is only plausible as seconds.
        howToRead:
          "viewsPerPlaylistStart is episodes watched per session started — the " +
          "closest thing YouTube gives you to a podcast retention number. " +
          "averageTimeInPlaylist appears to be in seconds in live data, although Google's " +
          "docs say minutes; sanity-check it before quoting it. playlistStarts, " +
          "viewsPerPlaylistStart and averageTimeInPlaylist count only plays on the web. " +
          "All values come straight from the API; this tool computes nothing.",
        rows,
      });
    }),
  );

  // --- yt_episode_race (derived view) ---

  server.registerTool(
    "yt_episode_race",
    {
      title: "Episode-over-episode race, normalised by age",
      description:
        "The derived view: compare several videos on equal terms by re-indexing each " +
        "one's daily numbers to days since its own publish date, so day 7 of a new " +
        "episode sits next to day 7 of the last five. Raw totals cannot answer 'is " +
        "this episode outperforming?' because an older video has simply had more days " +
        "to accumulate; this removes that. Returns each video's cumulative curve by " +
        "age plus a leaderboard at the oldest day all of them have reached, with each " +
        "video's raw per-day API values returned alongside the running totals. Costs " +
        "1 YouTube Data API quota unit for publish dates (required — the " +
        "normalisation is impossible without them) plus one Analytics query per video, " +
        "and one more when as_of_date is recent enough for data to be missing.",
      inputSchema: {
        video_ids: z
          .array(z.string())
          .min(2)
          .max(10)
          .describe(
            "Two to ten video IDs to compare. Get them from yt_top_videos, or use " +
              "your last N episode IDs.",
          ),
        window_days: z
          .number()
          .int()
          .optional()
          .default(28)
          .describe(
            "How many days after publish to track, 1-90. Each video's curve is " +
              "truncated at its actual age, or at the last day YouTube has processed if " +
              "that is earlier, rather than padded with zeros.",
          ),
        metric: z
          .enum(["views", "estimatedMinutesWatched"])
          .optional()
          .default("views")
          .describe("Which metric to race on."),
        as_of_date: z
          .string()
          .optional()
          .describe(
            "Treat this date as 'today', YYYY-MM-DD. Defaults to yesterday (UTC). If " +
              "YouTube has not processed data up to it yet, curves stop at the last " +
              "day with channel activity, returned as dataThrough. Pass a date at least 4 days back " +
              "for a reproducible comparison.",
          ),
      },
      annotations: buildAnnotations("Episode-over-episode race, normalised by age"),
    },
    guard(async ({ video_ids, window_days, metric, as_of_date }) => {
      const c = need();
      const ids = video_ids.map(assertVideoId);
      const window = Math.min(Math.max(1, window_days), 90);
      const asOf = as_of_date ? assertDate("as_of_date", as_of_date) : defaultEndDate();

      // Publish dates are not optional here, unlike the title lookup elsewhere:
      // without them there is no age axis and the tool has nothing to compute.
      const meta = await resolveTitles(c, ids, true, hasDataScope);
      if (meta.note) {
        throw new ScopeError(
          "/youtube/v3/videos",
          DATA_SCOPE +
            " (yt_episode_race needs publish dates to normalise by age; there is no " +
            "way to compute this view without them)",
        );
      }

      // Recent days are not processed yet. Counting them as zeros would hit only
      // the newest video, and the leaderboard is pinned to that video's age, so
      // it would lose a race it may be winning. When as-of reaches into that
      // period, ask which channel days have data and stop every curve there.
      const settled = settledThrough();
      let dataThrough = asOf;
      if (asOf > settled) {
        const recent = toObjects(
          await c.report({
            startDate: settled,
            endDate: asOf,
            metrics: [metric],
            dimensions: ["day"],
            sort: "day",
          }),
        );
        dataThrough = recent
          .filter((r) => Number(r[metric] ?? 0) > 0)
          .reduce((latest, r) => (String(r.day) > latest ? String(r.day) : latest), settled);
      }

      const videos: Record<string, unknown>[] = [];
      for (const id of ids) {
        const publishedAt = meta.published.get(id);
        if (!publishedAt) {
          videos.push({
            videoId: id,
            error: "No publish date returned for this ID — check that it exists and belongs to this channel.",
          });
          continue;
        }
        const publishDate = pacificDate(publishedAt);
        const ageDays = daysBetween(publishDate, asOf);
        if (ageDays < 0) {
          videos.push({
            videoId: id,
            title: meta.titles.get(id),
            publishedAt,
            note: `Published after as_of_date (${asOf}); nothing to measure yet.`,
          });
          continue;
        }
        const daysWithData = daysBetween(publishDate, dataThrough) + 1;
        if (daysWithData < 1) {
          videos.push({
            videoId: id,
            title: meta.titles.get(id),
            publishedAt,
            ageDays,
            note:
              `Published after ${dataThrough}, the last day with data for the channel. Its views ` +
              "are not available yet; this is not zero views.",
          });
          continue;
        }
        // Ask only for the days that exist. Querying past `dataThrough` returns
        // nothing or zeros, which would pad the curve into a fake flatline.
        const length = Math.min(daysWithData, window);
        const endDate = addDays(publishDate, length - 1);
        const res = await c.report({
          startDate: publishDate,
          endDate,
          metrics: [metric],
          dimensions: ["day"],
          filters: [`video==${id}`],
          sort: "day",
        });
        const points: DailyPoint[] = toObjects(res).map((r) => ({
          day: String(r.day),
          value: Number(r[metric] ?? 0),
        }));
        // alignToAge would turn an empty report into a curve of zeros.
        if (points.length === 0) {
          videos.push({
            videoId: id,
            title: meta.titles.get(id),
            publishedAt,
            ageDays,
            note: NO_ROWS_NOTE,
          });
          continue;
        }
        const series = alignToAge(points, publishDate, length);
        videos.push({
          videoId: id,
          title: meta.titles.get(id),
          publishedAt,
          ageDays,
          daysTracked: length,
          total: series.total,
          // `daily` is what the API returned, re-indexed but not transformed.
          // It travels with the running totals so the caller always has the
          // original values next to anything this server computed.
          daily: series.daily,
          cumulative: series.cumulative,
        });
      }

      // The only honest comparison point is the oldest day every video has
      // actually reached. Comparing a 30-day total against a 3-day total is the
      // exact mistake this tool exists to prevent, so the leaderboard is pinned
      // to the minimum.
      const tracked = videos.filter((v) => typeof v.daysTracked === "number");
      const comparableAtDay =
        tracked.length > 0
          ? Math.min(...tracked.map((v) => (v.daysTracked as number) - 1))
          : null;

      const leaderboard =
        comparableAtDay === null
          ? undefined
          : tracked
              .map((v) => ({
                videoId: v.videoId,
                title: v.title,
                value: (v.cumulative as number[])[comparableAtDay] ?? 0,
              }))
              .sort((a, b) => b.value - a.value);

      return json({
        metric,
        windowDays: window,
        asOfDate: asOf,
        dataThrough,
        comparableAtDay,
        howToRead:
          "daily[n] is the API's own value for the nth day after that video's publish " +
          "date, so index 0 is publish day (Pacific time, as in every YouTube report). " +
          "Curves stop at dataThrough; ageDays runs to asOfDate. When asOfDate is within " +
          "the last few days, dataThrough is the last day the channel had any activity, " +
          "because YouTube can return unprocessed days as 0. That day may still be partial, so " +
          "pass an asOfDate at least 4 days back before calling a close race. cumulative[n] is the running sum of " +
          "daily[0..n]. leaderboard ranks every video at " +
          `day ${comparableAtDay ?? "n/a"} — the oldest age all of them have reached.`,
        // Named explicitly so nothing this server calculated can be mistaken for
        // a figure YouTube reported. Everything else in this response is the
        // API's own value, re-indexed but not transformed.
        computedFields: [
          "cumulative",
          "total",
          "ageDays",
          "daysTracked",
          "dataThrough",
          "comparableAtDay",
          "leaderboard",
        ],
        leaderboard,
        videos,
      });
    }),
  );

  return server;
}

export { errorResult };
