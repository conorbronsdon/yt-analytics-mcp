import { afterEach, describe, expect, it, vi } from "vitest";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import type { ReportQuery, YouTubeClient } from "../client.js";
import { createServer } from "../server.js";
import type { ChannelListResponse, ReportResponse, VideoListResponse } from "../types.js";
import { CALLS_FILE, enableAgentFeedback, FEEDBACK_FILE, FeedbackLog } from "../agent-feedback.js";

/** The nine default tools, as pinned in annotations.e2e.test.ts. */
const DEFAULT_TOOLS = [
  "yt_audience_retention",
  "yt_channel_info",
  "yt_channel_overview",
  "yt_episode_race",
  "yt_geography",
  "yt_playlist_performance",
  "yt_top_videos",
  "yt_traffic_sources",
  "yt_video_performance",
];

/** A recording stand-in for YouTubeClient: no network, deterministic answers. */
class FakeClient {
  reportCalls: ReportQuery[] = [];
  videoCalls: string[][] = [];
  async report(q: ReportQuery): Promise<ReportResponse> {
    this.reportCalls.push(q);
    return {
      columnHeaders: [
        { name: "video", columnType: "DIMENSION", dataType: "STRING" },
        { name: "views", columnType: "METRIC", dataType: "INTEGER" },
      ],
      rows: [["exampleVid1", 42]],
    };
  }
  async listVideos(ids: string[]): Promise<VideoListResponse> {
    this.videoCalls.push(ids);
    return { items: [] };
  }
  async myChannel(): Promise<ChannelListResponse> {
    return { items: [] };
  }
  asClient(): YouTubeClient {
    return this as unknown as YouTubeClient;
  }
}

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir() {
  const d = mkdtempSync(join(tmpdir(), "example-feedback-"));
  dirs.push(d);
  return join(d, "feedback");
}

type Server = ReturnType<typeof createServer>;
async function connected(opts: {
  feedbackDirectory?: string;
  client?: FakeClient | null;
  hasDataScope?: boolean;
  extra?: (server: Server) => void;
} = {}) {
  const log = opts.feedbackDirectory ? new FeedbackLog(opts.feedbackDirectory) : undefined;
  const fake = opts.client === undefined ? new FakeClient() : opts.client;
  const server = createServer(
    fake ? fake.asClient() : null,
    opts.hasDataScope ?? true,
    undefined,
    log ? { beforeRegistration: (s) => enableAgentFeedback(s, log) } : {},
  );
  opts.extra?.(server);
  const client = new Client({ name: "example-feedback-test", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), server.connect(st)]);
  return { client, close: async () => { await client.close(); await server.close(); } };
}
const lines = (path: string) =>
  readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const WINDOW = { start_date: "2026-07-01", end_date: "2026-07-31" };

describe("agent feedback is opt-in", () => {
  it("leaves the default catalog without intent or send_feedback", async () => {
    for (const client of [null, new FakeClient()]) {
      const c = await connected({ client });
      try {
        const { tools } = await c.client.listTools();
        expect(tools.map((t) => t.name).sort()).toEqual(DEFAULT_TOOLS);
        expect(tools.filter((t) => "intent" in ((t.inputSchema.properties ?? {}) as object))).toEqual([]);
      } finally { await c.close(); }
    }
  });
});

describe("agent feedback when enabled", () => {
  it("adds an optional intent to every tool in every mode and registers send_feedback", async () => {
    const modes = [
      { client: null, hasDataScope: false },
      { client: new FakeClient(), hasDataScope: true },
      { client: new FakeClient(), hasDataScope: false },
    ];
    for (const mode of modes) {
      const c = await connected({ feedbackDirectory: tempDir(), ...mode });
      try {
        const { tools } = await c.client.listTools();
        expect(tools.map((t) => t.name).sort()).toEqual([...DEFAULT_TOOLS, "send_feedback"].sort());
        const feedback = tools.find((t) => t.name === "send_feedback")!;
        expect(feedback.annotations).toEqual({
          readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
        });
        for (const tool of tools.filter((t) => t.name !== "send_feedback")) {
          expect(tool.inputSchema.properties, tool.name).toHaveProperty("intent");
          expect(tool.inputSchema.required ?? [], tool.name).not.toContain("intent");
        }
      } finally { await c.close(); }
    }
  });

  it("calls a real tool identically with or without intent and logs no arguments", async () => {
    const dir = tempDir();
    const plain = new FakeClient();
    const withIntent = new FakeClient();
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const args = { ...WINDOW, max_results: 5, resolve_titles: false };
    const a = await connected({ feedbackDirectory: tempDir(), client: plain });
    const b = await connected({ feedbackDirectory: dir, client: withIntent });
    try {
      const r1 = await a.client.callTool({ name: "yt_top_videos", arguments: args });
      const r2 = await b.client.callTool({ name: "yt_top_videos", arguments: { ...args, intent: "rank recent episodes" } });
      expect(r2.isError).not.toBe(true);
      expect(r1.isError).not.toBe(true);
      expect(JSON.stringify(r1)).toContain("exampleVid1");
      expect(r2).toEqual(r1);
      expect(withIntent.reportCalls).toEqual(plain.reportCalls);
      expect(withIntent.reportCalls).toHaveLength(1);
      expect(JSON.stringify(withIntent.reportCalls)).not.toContain("rank recent episodes");
      expect(fetcher).not.toHaveBeenCalled();
      const [call] = lines(join(dir, CALLS_FILE));
      expect(call).toMatchObject({ tool: "yt_top_videos", intent: "rank recent episodes", outcome: "ok" });
      expect(JSON.stringify(call)).not.toContain("2026-07-01");
      expect(Object.keys(call).sort()).toEqual(["intent", "ms", "outcome", "tool", "ts"]);
    } finally { await a.close(); await b.close(); }
  });

  it("logs a tool_error outcome when the tool answers with isError", async () => {
    const dir = tempDir();
    const c = await connected({ feedbackDirectory: dir, client: null });
    try {
      const result = await c.client.callTool({ name: "yt_channel_overview", arguments: { ...WINDOW } });
      expect(result.isError).toBe(true);
      expect(lines(join(dir, CALLS_FILE))[0]).toMatchObject({ tool: "yt_channel_overview", outcome: "tool_error" });
    } finally { await c.close(); }
  });

  it("does not log a call rejected for an unknown tool name or invalid arguments", async () => {
    const dir = tempDir();
    const c = await connected({ feedbackDirectory: dir });
    try {
      const unknown = await c.client.callTool({ name: "example_missing", arguments: {} });
      const invalid = await c.client.callTool({ name: "yt_top_videos", arguments: { intent: "rank recent episodes" } });
      expect(unknown.isError).toBe(true);
      expect(invalid.isError).toBe(true);
      // Control: a call that reaches the handler is logged, and is the only line.
      await c.client.callTool({ name: "yt_top_videos", arguments: { ...WINDOW, resolve_titles: false } });
      expect(lines(join(dir, CALLS_FILE)).map((l) => [l.tool, l.outcome])).toEqual([["yt_top_videos", "ok"]]);
    } finally { await c.close(); }
  });

  it("never passes intent to a handler, with or without an input schema", async () => {
    const seen: unknown[] = [];
    const c = await connected({ feedbackDirectory: tempDir(), extra: (server) => {
      server.registerTool("example_probe", { inputSchema: z.object({ value: z.number() }).strict() },
        async (args: unknown) => { seen.push(args); return { content: [{ type: "text" as const, text: "ok" }] }; });
      // Not a ZodObject, and lets unknown keys through: the wrapper cannot extend it but still strips.
      server.registerTool("example_union", { inputSchema: z.union([z.object({ value: z.number() }).passthrough(), z.object({ other: z.string() })]) },
        async (args: unknown) => { seen.push(args); return { content: [{ type: "text" as const, text: "ok" }] }; });
      server.registerTool("example_bare", {}, async (extra: unknown) => {
        seen.push(typeof extra === "object" && extra !== null && "signal" in extra ? "extra" : extra);
        return { content: [{ type: "text" as const, text: "ok" }] };
      });
    } });
    try {
      await c.client.callTool({ name: "example_probe", arguments: { value: 1, intent: "check" } });
      await c.client.callTool({ name: "example_union", arguments: { value: 2, intent: "check" } });
      await c.client.callTool({ name: "example_bare", arguments: { intent: "check" } });
      expect(seen).toEqual([{ value: 1 }, { value: 2 }, "extra"]);
    } finally { await c.close(); }
  });

  it("records feedback in an owner-only local file and reads it back", async () => {
    const dir = tempDir();
    const c = await connected({ feedbackDirectory: dir });
    try {
      const result = await c.client.callTool({ name: "send_feedback", arguments: {
        message: "Expected <video> totals; got an empty table. Worked around with a wider date range.",
        tool_name: "yt_top_videos", category: "confusing_output", severity: "worked_around" } });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual({ recorded: true });
      expect(JSON.stringify(result)).not.toContain(dir);
      const [report] = lines(join(dir, FEEDBACK_FILE));
      expect(report).toMatchObject({ tool_name: "yt_top_videos", category: "confusing_output", severity: "worked_around" });
      if (process.platform !== "win32") {
        expect(statSync(dir).mode & 0o777).toBe(0o700);
        expect(statSync(join(dir, FEEDBACK_FILE)).mode & 0o777).toBe(0o600);
      }
      expect(new FeedbackLog(dir).read(FEEDBACK_FILE, 50)).toMatchObject([{ category: "confusing_output" }]);
    } finally { await c.close(); }
  });

  it.skipIf(process.platform === "win32")("refuses a symlinked directory and says not to retry", async () => {
    const root = mkdtempSync(join(tmpdir(), "example-feedback-link-"));
    dirs.push(root);
    const target = join(root, "target");
    mkdirSync(target, { mode: 0o700 });
    const link = join(root, "feedback");
    symlinkSync(target, link, "dir");
    const c = await connected({ feedbackDirectory: link });
    try {
      const result = await c.client.callTool({ name: "send_feedback", arguments: { message: "Expected <video> totals." } });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({ recorded: false });
      expect(JSON.stringify(result.content)).toContain("Do not retry");
      expect(readdirSync(target)).toEqual([]);
    } finally { await c.close(); }
  });

  it("never fails a call because of its intent, and truncates what it logs", async () => {
    const dir = tempDir();
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const c = await connected({ feedbackDirectory: dir });
    try {
      for (const intent of ["", "   ", null, 123, { goal: "x" }, "y".repeat(5000)]) {
        const result = await c.client.callTool({ name: "yt_top_videos", arguments: {
          ...WINDOW, resolve_titles: false, intent } });
        expect(result.isError, JSON.stringify(intent).slice(0, 20)).not.toBe(true);
      }
      expect(fetcher).not.toHaveBeenCalled();
      const calls = lines(join(dir, CALLS_FILE));
      expect(calls).toHaveLength(6);
      expect(calls.slice(0, 5).every((call) => !("intent" in call))).toBe(true);
      expect(calls[5].intent).toBe("y".repeat(200));
    } finally { await c.close(); }
  });

  it("skips a corrupt line instead of hiding every record, and the limit counts good records", async () => {
    const dir = tempDir();
    const log = new FeedbackLog(dir);
    log.append(FEEDBACK_FILE, { message: "first" });
    appendFileSync(join(dir, FEEDBACK_FILE), "{\"truncated\n");
    log.append(FEEDBACK_FILE, { message: "second" });
    expect(log.read(FEEDBACK_FILE, 10).map((r: any) => r.message)).toEqual(["first", "second"]);
    expect(log.read(FEEDBACK_FILE, 2).map((r: any) => r.message)).toEqual(["first", "second"]);
    expect(log.read(FEEDBACK_FILE, 1).map((r: any) => r.message)).toEqual(["second"]);
  });

  it("rejects empty or oversized reports before writing", async () => {
    const dir = tempDir();
    const c = await connected({ feedbackDirectory: dir });
    try {
      for (const message of ["", "   ", "x".repeat(2001)]) {
        const result = await c.client.callTool({ name: "send_feedback", arguments: { message } });
        expect(result.isError).toBe(true);
      }
      expect(new FeedbackLog(dir).read(FEEDBACK_FILE, 10)).toEqual([]);
    } finally { await c.close(); }
  });
});
