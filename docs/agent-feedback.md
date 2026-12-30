# Agent feedback

An opt-in way for the agents using this server to tell you what's broken. It
is off by default and works only on local stdio, the server's only transport.
Nothing is sent to YouTube, Google or anywhere else.

## Enable

Set `YT_ANALYTICS_AGENT_FEEDBACK=1` in the server's environment and restart it.

When enabled:

- **`send_feedback`** is added. An agent calls it once per distinct problem: a
  tool error, a missing capability, or confusing output or documentation. The
  report names what it expected, what happened and any workaround. Fields:
  `message` (required, at most 2,000 characters), plus optional `tool_name`,
  `category` (`tool_error`, `missing_capability`, `confusing_output`,
  `documentation`, `other`) and `severity` (`blocked`, `worked_around`,
  `friction`). The description asks for placeholders instead of names, IDs or
  titles, and says not to retry a failed report. The tool returns only
  `recorded: true` or an error.
- **`send_feedback` is the one tool that is not read-only** (`readOnlyHint:
  false`). It writes only to the local log below; it never writes to YouTube.
  The nine analytics tools stay read-only.
- **Every tool except `send_feedback` gains an optional `intent`.** It's a phrase of at most 200
  characters naming the goal of the call. An empty value is ignored and a
  longer one is truncated, so it can never fail the call. The server removes it
  before the tool runs, so it never changes behaviour or a YouTube request.
  `send_feedback` accepts an `intent` too, but ignores it and does not log it.
- **Each call that reaches a tool other than `send_feedback` appends one line to a call
  log:** tool name, intent if given, outcome (`ok`, `tool_error` or `error`)
  and duration. Other arguments and results, including any YouTube Analytics
  data, are never logged. `send_feedback` writes only the feedback file and
  gets no call-log line, and a call with an unknown tool name or invalid
  arguments is rejected without being logged.

The default catalog (9 tools) and its schemas are unchanged when the setting
is off.

## Read the feedback

There is no CLI subcommand; the files are plain JSON Lines, one object per
line:

```sh
tail -n 50 ~/.yt-analytics-mcp/feedback/feedback.jsonl   # latest reports
tail -n 50 ~/.yt-analytics-mcp/feedback/calls.jsonl      # latest tool calls with intent and outcome
```

Both files live in `~/.yt-analytics-mcp/feedback/` (on Windows,
`%USERPROFILE%\.yt-analytics-mcp\feedback\`). On macOS and Linux the directory
is created 0700 and the files 0600; on Windows they inherit the folder's
access rules. The server refuses to write through a symlink or into a
directory or file other users can read. Each file stops growing at about
5 MiB (a concurrent append can overshoot by a line); once full,
`send_feedback` returns an error and the call log stops. Delete the folder to
reset.

Reports are written by a model and can be wrong. Reproduce a problem before
acting on it. A report or an intent can still contain user content despite
the instructions, so review both files before sharing them.

## Why opt-in and local

Anthropic's Software Directory Policy says software "must not collect
extraneous conversation data, even for logging purposes". OpenAI's Apps SDK
guidance allows "a brief, task-specific user intent field only when it
meaningfully improves execution". A local log you turn on for your own
debugging meets both. Exporting the data to a tracing service would be a new
outbound flow and is not supported.

The pattern comes from Braintrust's MCP tracing guidance (a `send_feedback`
tool and an `intent` field) and from Granola's and Sanity's feedback tools.
