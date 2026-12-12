# Architecture

Navi uses model-selected tools. The model selects a structured tool. Deterministic modules validate and execute the action.

```mermaid
flowchart TD
  input["Message input"] --> entry["Entry guards"]
  entry --> decision["Model decision"]
  decision --> contract["Tool contract"]
  contract --> api["Agent API"]
  api --> calendar["Calendar API"]
  api --> inbox["Todo inbox"]
  api --> scheduler["Scheduler"]
  api --> reminder["Reminder queue"]
  api --> memory["Local memory"]
  calendar --> reply["Short reply"]
  inbox --> reply
  scheduler --> reply
  reminder --> reply
```

## Principles

- Entry guards only handle operational checks such as empty input, duplicate messages, length limits, and runtime configuration.
- The model is the only semantic decision layer.
- Use the model and tool schemas for new intent handling. Use server-owned state to bind confirmations to the exact preview and check its age, identity, and scope. Use regular expressions for structured formats such as dates, times, durations, and meeting access details. Do not add phrase lists or patterns for deciding intent.
- Tool contracts validate all model-selected actions before execution.
- Calendar writes, updates, and deletions are performed only by the calendar API.
- Schedule proposals and conflict resolution require confirmation. Deletions require a preview except for the verified WeChat retraction described below.
- The todo inbox stores unscheduled items separately from calendar events.
- Local memory can provide schedule preferences, but it cannot write or move calendar events by itself.
- Secrets stay in `.env`; non-secret defaults stay in `config/settings.local.json`.

## WeChat server

The self-hosted WeChat service lives under [server/](server/README.md). The signed channel hands messages to a per-account queue. The calendar service persists the conversation, checks the selected action against the calendar, and records the result before replying. The standalone application has its own entry point.

`npm run build:runtime` compiles `src/` into `dist/runtime/`. It installs the modules listed in [the shared module manifest](scripts/navi-shared-modules.json) in `server/next/legacy/`. This directory is generated entirely from `src/` and the WeChat clock policy in `config/`. WeChat and the standalone client share source and retain channel-specific presentation and time defaults. Build before restarting the service or include the assembled directory in the server package.

Decision prompts have a small common section and optional instructions selected from trusted turn state. The WeChat runner puts availability-table details on the matching tool and only attaches follow-up instructions when their state exists. Server-side validation, authorization and calendar receipts continue to govern execution.

Each tool definition stays the same across sessions. The common profile contains routine tools. Expanded processing provides planning, memory management, batch deletion and other specialized tools. Stable instructions and policies come first. Event references, short-term state, the current message and the precise clock follow as turn data. The server verifies event references before execution. A trusted gateway can opt in to JSON responses and a reasoning budget per route.

The managed model gateway selects the facade protocol for every assigned source. Custom completion adapters declare their own protocol. The WeChat runner exposes 16 routine tools. The adapter in server/next/agent/tool-facade.mjs translates a named request into one existing tool call. Confirmation routes come from the current server-issued reference, including in the expanded profile. The original action validator, scope restrictions, previews, read-back and provider receipts remain authoritative.

Only inspect_calendar, inspect_todos and inspect_memory can run together. The runner reserves a read slot before any asynchronous access and checks the lease for each read. A mixed response must wait for read results before submitting an action. Incomplete calendar reads block changes until the missing dates have been verified. A single selection lock covers regular, extended and special tools for the turn. The runner never performs a write itself.

The WeChat projection in src/decision/model/prompt.ts omits duplicate rows and completed receipts. The saved state retains full recovery records. Todo summaries and detailed reads share the last displayed numbering, including gaps. Preview references are computed before projection. The standalone decision API still uses the original context.

The WeChat ingress records each verified message and deduplicates its original ID before building a short batch. The queue claims only a consecutive prefix for the same conversation and binding under one lease. A batch has one visible reply and separate durable receipts for each original message. Chat, status and briefings share one date-ordered todo list. Numbered changes resolve against the last displayed list and check that each selected todo still exists. A briefing only publishes its list after delivery succeeds.

The queue wakes at the persisted batch deadline. The direct bridge keeps a local reply journal and recovers replies saved before the send attempt. A slow task can emit a separate progress update once per original intake, without writing it to the business conversation. If WeChat might already have accepted a final reply, the bridge holds the outcome for review.

The reminder worker records the latest delivered item for that WeChat binding and conversation. Calendar follow-ups verify the original calendar. Todo follow-ups verify the exact todo and sent receipt. The scoped store changes a todo and its pending notification in the same transaction. A late completion clears its pending notification. The evening briefing asks about an untouched todo after five days and waits for the user's decision.

Undo stores the most recent verified single-event write and its source calendar. A complete calendar read must still match that snapshot before the existing executor can reverse it. Explicitly deleting the last newly created single event in WeChat can skip the preview for five minutes. The original calendar binding, creation timestamp, event ID and current fields must match. Lists, edits, recurrence, lookups, batch actions and ambiguous results never grant this exception. The ordinary deletion executor still owns cleanup.

The WeChat create facade resolves a source todo by its displayed number or unique title. The resulting source ID follows the draft through conflicts. The executor checks the source before writing and only completes it after a calendar receipt. The reply also checks the returned todo list. A mixed voice turn may reschedule one event before independent todo steps. Each step keeps its own evidence and receipt.

The media reader preserves speaker turns. Only the decision model interprets negotiations. The image path always stages a draft. Single-day reads and write receipts share the travel checks in src/reply/event-format.ts. The existing notification worker calls weekend-briefing.mjs in the owner's time zone. Weekly summaries require a complete seven-day read and never trigger an extra delivery.

The notification role runs a daily memory sweep at each person's local hour. It saves the derived experience and that day's marker together. Confirmed preferences stay authoritative. Recurrence rules used for writes and reminders share a single representation. The WeChat media bridge can transcribe or read supplied attachments through cloud endpoints after a bounded conversion. Image output can only enter the calendar through the confirmation flow.

The scheduler subtracts verified busy intervals once for free-time suggestions, copyable availability and briefing suggestions. A prospective meeting uses the regular schedule confirmation. The executor checks again for conflicts before writing. The image flow keeps up to five numbered drafts for ten minutes and retains the original calendar. It validates chosen indices and any supplied clock before passing the confirmed drafts to the regular calendar executor.

A single event that conflicts with existing calendar entries can offer up to two verified same-day alternatives. The conflict preview binds the displayed slots to its confirmation reference. The executor checks the supplied ordinal or clock, reads the calendar again, and writes through the regular calendar API.

Briefings can suggest a verified open interval for a due or repeatedly postponed todo. A weekly memory question requires repeated scheduling feedback and a sent briefing receipt before an explicit answer can confirm it. Meeting reminders only add access details from a verified event snapshot or a single clearly related todo.


## Main Modules

- `src/entry`: operational request guards.
- `src/decision`: model client and structured decision interface.
- `src/tool-contract`: tool schemas and validation.
- `src/agent-api`: main assistant orchestration surface.
- `src/calendar-api`: deterministic calendar operations.
- `src/seed-lite`: lightweight todo inbox.
- `src/scheduler`: schedule proposal generation.
- `src/briefing`: daily briefings and workbench summaries.
- `src/wechat-reminder`: reminder queue support.
- `src/settings`: non-secret settings loader.
- `src/status-overview`: read-only pending-state overview.

## Configuration

```text
.env
  secrets and external service IDs

config/settings.local.json
  non-secret product defaults
```

The standalone examples are `.env.example` and `config/settings.example.json`. The server loads a separate operator-supplied configuration.

## Public Release Boundary

Use [PUBLICATION.md](PUBLICATION.md) to separate distributable sources from private host configuration, account data, and deployment records.
