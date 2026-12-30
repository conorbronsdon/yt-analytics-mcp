import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CALLS_FILE, enableAgentFeedback, FEEDBACK_FILE, FeedbackLog } from "../agent-feedback.js";
import type { YouTubeClient } from "../client.js";
import { createServer } from "../server.js";

const W = { start_date: "2026-07-01", end_date: "2026-07-31" };
const IDS = ["9QQA4TZvEKU", "PJ-3hXAUotI"];

/** Valid arguments for every tool, so the made-up one is the only thing wrong. */
const VALID: Record<string, Record<string, unknown>> = {
  yt_channel_info: {},
  yt_channel_overview: W,
  yt_traffic_sources: W,
  yt_top_videos: W,
  yt_video_performance: { ...W, video_ids: IDS },
  yt_audience_retention: { ...W, video_id: IDS[0] },
  yt_geography: W,
  yt_playlist_performance: W,
  yt_episode_race: { video_ids: IDS, as_of_date: "2026-07-31" },
};
const FEEDBACK = { send_feedback: { message: "Expected <video> totals." } };

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function connect(feedback: boolean) {
  const requests: string[] = [];
  const fake = {
    report: async () => (requests.push("report"), { rows: [] }),
    listVideos: async () => (requests.push("videos"), {
      items: IDS.map((id) => ({ id, snippet: { title: id, publishedAt: "2026-07-01T16:00:00Z" } })),
    }),
    myChannel: async () => (requests.push("channel"), { items: [{ id: "UCexample" }] }),
  } as unknown as YouTubeClient;
  const root = mkdtempSync(join(tmpdir(), "yt-unknown-args-"));
  dirs.push(root);
  const dir = join(root, "feedback");
  const server = createServer(fake, true, undefined, feedback
    ? { beforeRegistration: (s) => enableAgentFeedback(s, new FeedbackLog(dir)) }
    : {});
  const mcp = new Client({ name: "unknown-args-test", version: "1.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), mcp.connect(ct)]);
  const { tools } = await mcp.listTools();
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = (await mcp.callTool({ name, arguments: args })) as {
      isError?: boolean; content: { text: string }[];
    };
    return { isError: res.isError === true, text: res.content[0].text };
  };
  return { requests, dir, tools, call };
}

describe.each([
  ["off", false, VALID],
  ["on", true, { ...VALID, ...FEEDBACK }],
] as const)("unknown arguments with agent feedback %s", (_label, feedback, args) => {
  const valid = args as Record<string, Record<string, unknown>>;

  it("covers every registered tool and advertises additionalProperties: false", async () => {
    const { tools } = await connect(feedback);
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(valid).sort());
    expect(tools.filter((t) => t.inputSchema.additionalProperties !== false).map((t) => t.name)).toEqual([]);
  });

  it.each(Object.keys(valid))("%s names the unknown argument, lists the valid ones, and does nothing", async (name) => {
    const { requests, dir, tools, call } = await connect(feedback);
    const names = Object.keys(tools.find((t) => t.name === name)!.inputSchema.properties ?? {});
    const res = await call(name, { ...valid[name], made_up: "x" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain(
      "Unknown argument: made_up. " +
        (names.length ? `Valid arguments: ${names.join(", ")}.` : "This tool takes no arguments."),
    );
    expect(requests).toEqual([]);
    expect(existsSync(dir)).toBe(false);
  });

  it.each(Object.keys(valid))("must-not-fire: %s still accepts valid arguments", async (name) => {
    const { call } = await connect(feedback);
    expect((await call(name, valid[name])).isError).toBe(false);
  });
});

describe("intent alongside strict arguments", () => {
  it("is accepted by every tool, whatever its value, when agent feedback is on", async () => {
    const { call, dir } = await connect(true);
    for (const [name, args] of Object.entries({ ...VALID, ...FEEDBACK })) {
      for (const intent of ["compare episodes", "", null, 123, { goal: "x" }, "y".repeat(5000)]) {
        const res = await call(name, { ...args, intent });
        expect(res.isError, `${name} ${JSON.stringify(intent).slice(0, 20)}`).toBe(false);
      }
    }
    // send_feedback accepts it but does not record it.
    expect(readFileSync(join(dir, FEEDBACK_FILE), "utf8")).not.toContain("intent");
    expect(readFileSync(join(dir, CALLS_FILE), "utf8")).toContain('"intent":"compare episodes"');
  });

  it("is an unknown argument like any other when agent feedback is off", async () => {
    const { call, requests } = await connect(false);
    const res = await call("yt_channel_info", { intent: "check" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("Unknown argument: intent. This tool takes no arguments.");
    expect(requests).toEqual([]);
  });

  it("names several unknown arguments at once", async () => {
    const { call } = await connect(false);
    expect((await call("yt_channel_info", { a: 1, b: 2 })).text).toContain("Unknown arguments: a, b.");
  });
});
