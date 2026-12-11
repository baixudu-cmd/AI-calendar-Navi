// P6.5 主动消息 LaunchAgent 资产测试：确保定时任务只走新版安全 runner。

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const launchAgentDir = path.join(process.cwd(), "ops/launchagents");
const scriptPath = path.join(process.cwd(), "scripts/run-proactive-launchagent.sh");
const fallbackLoopPath = path.join(process.cwd(), "scripts/run-proactive-loop.sh");

describe("proactive LaunchAgent assets", () => {
  it("defines three new proactive LaunchAgent labels without legacy paths", () => {
    const files = [
      "com.navi-calendar.proactive-morning.plist",
      "com.navi-calendar.proactive-evening.plist",
      "com.navi-calendar.proactive-reminder.plist",
    ];

    const combined = files.map((file) => fs.readFileSync(path.join(launchAgentDir, file), "utf8")).join("\n");

    expect(combined).toContain("com.navi-calendar.proactive-morning");
    expect(combined).toContain("com.navi-calendar.proactive-evening");
    expect(combined).toContain("com.navi-calendar.proactive-reminder");
    expect(combined).toContain("scripts/run-proactive-launchagent.sh");
    expect(combined).not.toContain("com.private-toki.calendar");
    expect(combined).not.toContain("push-weixin-calendar.mjs");
    expect(combined).not.toContain(`${"tracklog"}-${"agent"}`);
  });

  it("runner keeps real read, real send, commit, and project state gates explicit", () => {
    const script = fs.readFileSync(scriptPath, "utf8");

    expect(script).toContain("LIVE_PROACTIVE_ENABLE_REAL_READ=1");
    expect(script).toContain("PROACTIVE_DELIVERY_MODE=wechat");
    expect(script).toContain("LIVE_PROACTIVE_ENABLE_WECHAT_SEND=1");
    expect(script).toContain("PROACTIVE_COMMIT=1");
    expect(script).toContain("PROACTIVE_STATE_FILE=");
    expect(script).toContain("PROACTIVE_SEED_FILE=");
    expect(script).toContain("WECHAT_REMINDER_STATE_FILE=");
    expect(script).toContain('PROACTIVE_REMINDER_LEAD_MINUTES="${PROACTIVE_REMINDER_LEAD_MINUTES:-45}"');
    expect(script).toContain("prepare_cli wechat-reminder-dispatcher-cli");
    expect(script).toContain("PROACTIVE_WECHAT_TARGET");
    expect(script).toContain("PROACTIVE_WECHAT_ACCOUNT_ID");
    expect(script).toContain("prepare_cli proactive-runtime-doctor-cli");
    expect(script).toContain('PROACTIVE_RUNTIME_ENABLE_LIVE=1 "$NODE_BIN" "${CLI_ARGS[@]}"');
    expect(script).toContain("PROACTIVE_RUNTIME_SKIP_DOCTOR");
    expect(script).toContain("prepare_cli proactive-briefing-cli");
    expect(script).toContain('CLI_ARGS=("dist/runtime/live/$entry.js")');
    expect(script).toContain('CLI_ARGS=(--import tsx "src/live/$entry.ts")');
    expect(script).toContain('exec "$NODE_BIN" "${CLI_ARGS[@]}"');
    expect(script).not.toMatch(/\bnpm\b/);
    expect(script).not.toContain("push-weixin-calendar.mjs");
    expect(script).not.toContain(`${"tracklog"}-${"agent"}`);
  });

  it("checks WeChat reminders frequently enough to stay close to the configured lead time", () => {
    const reminderPlist = fs.readFileSync(path.join(launchAgentDir, "com.navi-calendar.proactive-reminder.plist"), "utf8");

    expect(reminderPlist).toContain("<key>StartInterval</key>");
    expect(reminderPlist).toContain("<integer>60</integer>");
  });

  it("runs the evening briefing at 20:30", () => {
    const eveningPlist = fs.readFileSync(path.join(launchAgentDir, "com.navi-calendar.proactive-evening.plist"), "utf8");
    const fallbackLoop = fs.readFileSync(fallbackLoopPath, "utf8");

    expect(eveningPlist).toContain("<key>Hour</key>\n    <integer>20</integer>");
    expect(eveningPlist).toContain("<key>Minute</key>\n    <integer>30</integer>");
    expect(fallbackLoop).toContain('PROACTIVE_EVENING_TIME="${PROACTIVE_EVENING_TIME:-20:30}"');
    expect(fallbackLoop).not.toContain('PROACTIVE_EVENING_TIME="${PROACTIVE_EVENING_TIME:-21:30}"');
  });

  it("keeps a fallback loop for morning, evening, and reminder when LaunchAgent bootstrap is unavailable", () => {
    const script = fs.readFileSync(fallbackLoopPath, "utf8");

    expect(script).toContain("PROACTIVE_LOOP_MODES");
    expect(script).toContain("PROACTIVE_MORNING_TIME");
    expect(script).toContain("PROACTIVE_EVENING_TIME");
    expect(script).toContain('run_mode "reminder"');
    expect(script).toContain('run_scheduled_mode "morning"');
    expect(script).toContain('run_scheduled_mode "evening"');
    expect(script).toContain("scripts/run-proactive-launchagent.sh");
    expect(script).not.toContain("push-weixin-calendar.mjs");
    expect(script).not.toContain(`${"tracklog"}-${"agent"}`);
  });
});
