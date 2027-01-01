/**
 * Error types for the YouTube Analytics MCP server.
 *
 * Every message is written for an agent that has to decide what to do next, so
 * each one names the fix rather than restating the status code. The bodies these
 * are built from were captured live on 2026-08-07 against
 * `youtubeanalytics.googleapis.com/v2/reports`; see `parseGoogleError`.
 */

import { existsSync } from "node:fs";

export class YouTubeAPIError extends Error {
  constructor(
    public statusCode: number,
    message: string,
    public endpoint: string,
  ) {
    super(`YouTube API error (${statusCode}) at ${endpoint}: ${message}`);
    this.name = "YouTubeAPIError";
  }
}

export class AuthError extends YouTubeAPIError {
  constructor(endpoint: string, detail?: string) {
    super(
      401,
      detail ||
        "Google rejected the credential. The OAuth token at " +
          "~/.config/gws/youtube_credentials.json may be revoked, expired, or for the " +
          "wrong Google account. Re-mint it with an installed-app OAuth flow requesting " +
          "the yt-analytics.readonly and youtube.readonly scopes — see the README.",
      endpoint,
    );
    this.name = "AuthError";
  }
}

/**
 * A credential whose token_uri is refused locally. No request was made, so the
 * message carries no HTTP status; it stays an AuthError so callers that handle
 * credential problems keep handling it.
 */
export class TokenUriRefusedError extends AuthError {
  constructor(label: string, detail: string) {
    super(label, detail);
    this.message = `Credential refused at ${label}: ${detail}`;
    this.name = "TokenUriRefusedError";
  }
}

/** Google refused an Analytics report for want of a scope. Its docs ask for both. */
export class ReportScopeError extends YouTubeAPIError {
  constructor(endpoint: string, missing: string[]) {
    super(
      403,
      "Google refused this report because the credential lacks an OAuth scope it needs. " +
        "YouTube Analytics reports need both yt-analytics.readonly and youtube.readonly. " +
        (missing.length
          ? `The saved credential does not list ${missing.join(" or ")}. `
          : "The saved credential lists both, so its scope list may be out of date. ") +
        "Re-run the OAuth consent flow requesting both scopes — see the README.",
      endpoint,
    );
    this.name = "ReportScopeError";
  }
}

export class ScopeError extends YouTubeAPIError {
  constructor(endpoint: string, scope: string) {
    super(
      403,
      `This tool needs the ${scope} OAuth scope, but the saved credential does not ` +
        "carry it. Re-run the OAuth consent flow requesting that scope and click " +
        "through consent again. Tools that only need the scopes you already have " +
        "keep working.",
      endpoint,
    );
    this.name = "ScopeError";
  }
}

export class QuotaError extends YouTubeAPIError {
  constructor(endpoint: string) {
    super(
      403,
      "Google Cloud project quota exhausted for this API. YouTube Analytics queries " +
        "are cheap, but the YouTube Data API v3 has a 10,000-unit daily default. If " +
        "you are resolving video titles in a loop, pass resolve_titles=false or wait " +
        "for the quota to reset (midnight Pacific).",
      endpoint,
    );
    this.name = "QuotaError";
  }
}

/**
 * The Google Cloud project behind the OAuth client has not enabled this API.
 *
 * A setup problem, not an ownership one, although both arrive as a 403.
 * Google's own message is kept because it carries the project number and the
 * console link that enables the API.
 */
export class ApiDisabledError extends YouTubeAPIError {
  constructor(endpoint: string, api: string, detail: string, workaround = "") {
    super(
      403,
      `The ${api} is not enabled in the Google Cloud project that owns this OAuth ` +
        "client. Enable it in the Google Cloud console, wait a few minutes, and retry. " +
        "The credential does not need to be re-minted." +
        workaround +
        (detail ? ` Google said: ${detail}` : ""),
      endpoint,
    );
    this.name = "ApiDisabledError";
  }
}

export class PermissionError extends YouTubeAPIError {
  constructor(endpoint: string) {
    super(
      403,
      "The signed-in Google account is not an owner of the channel this query asks " +
        "about. YouTube Analytics only serves owner-side data: you can read your own " +
        "channel's numbers, never someone else's. Check which account minted the " +
        "credential with yt_channel_info.",
      endpoint,
    );
    this.name = "PermissionError";
  }
}

/** A 403 whose body matches none of the known causes. Reports it, never guesses. */
export class UnclearForbiddenError extends YouTubeAPIError {
  constructor(endpoint: string, message: string, reason: string) {
    super(
      403,
      "Google refused this request, and its response does not match a cause this server " +
        "recognises (API not enabled, missing scope, quota, or channel ownership). " +
        `Google said: ${message || "(no message)"}` +
        (reason ? ` [reason: ${reason}]` : ""),
      endpoint,
    );
    this.name = "UnclearForbiddenError";
  }
}

export class RateLimitError extends YouTubeAPIError {
  /** Google sends per-minute limits as 429 or as 403. */
  constructor(endpoint: string, statusCode = 429) {
    super(
      statusCode,
      "Rate limited by Google. Wait a moment and retry, or narrow the date range / " +
        "lower max_results.",
      endpoint,
    );
    this.name = "RateLimitError";
  }
}

/**
 * HTTP 400 "The query is not supported."
 *
 * The single most common failure against this API and the least informative
 * message Google returns — it is the same string for an over-cap `maxResults`,
 * a missing `sort` on a `video`-dimension report, and an illegal
 * dimension/metric combination. All three were reproduced live on 2026-08-07.
 * The server builds every request itself, so a caller should almost never see
 * this; when they do, the likely causes are worth listing.
 */
export class UnsupportedQueryError extends YouTubeAPIError {
  constructor(endpoint: string, detail: string) {
    super(
      400,
      `${detail} This usually means an unsupported dimension/metric combination, a ` +
        "max_results above the report's cap (200 for top-videos reports, 250 for " +
        "city reports, 25 for detail reports), or a report that requires a sort " +
        "order and did not get one.",
      endpoint,
    );
    this.name = "UnsupportedQueryError";
  }
}

export class BadRequestError extends YouTubeAPIError {
  constructor(endpoint: string, detail: string) {
    super(400, detail, endpoint);
    this.name = "BadRequestError";
  }
}

/**
 * What a credential file must hold to be loaded: google-auth's
 * `Credentials.to_json()` output, of which `GoogleAuth.tryLoad` needs these
 * three fields.
 */
export const CREDENTIAL_FORMAT_HINT =
  "It must be a JSON file with client_id, client_secret and refresh_token, " +
  "such as google-auth's Credentials.to_json() output.";

/**
 * Thrown when the credential file is absent or unusable. Surfaced per-tool.
 * A file that exists but cannot be used is reported as such, so a wrong file
 * format is not mistaken for a wrong path.
 */
export class CredentialMissingError extends Error {
  constructor(path: string) {
    super(
      (existsSync(path)
        ? `YouTube OAuth credential at ${path} is not usable. ${CREDENTIAL_FORMAT_HINT} `
        : `YouTube OAuth credential not found at ${path}. `) +
        "Mint one by running an installed-app OAuth flow for the " +
        "https://www.googleapis.com/auth/yt-analytics.readonly and " +
        "https://www.googleapis.com/auth/youtube.readonly scopes — see the README. " +
        "Set YT_ANALYTICS_CREDENTIALS_PATH to use a different location.",
    );
    this.name = "CredentialMissingError";
  }
}

/** The `error` envelope Google returns on a failed request. */
interface GoogleErrorBody {
  error?: {
    code?: number;
    message?: string;
    status?: string;
    errors?: { message?: string; reason?: string; domain?: string }[];
  };
}

/**
 * Pull the human-readable message and machine `reason` out of a Google error
 * body. Returns empty strings rather than throwing: the body is not guaranteed
 * to be JSON (an HTML error page from a proxy is possible), and a parse failure
 * must not mask the original HTTP status.
 */
export function parseGoogleError(body: string): { message: string; reason: string } {
  try {
    const parsed = JSON.parse(body) as GoogleErrorBody;
    return {
      message: parsed.error?.message ?? "",
      reason: parsed.error?.errors?.[0]?.reason ?? "",
    };
  } catch {
    return { message: "", reason: "" };
  }
}
