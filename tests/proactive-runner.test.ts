// 在临时项目中用假 CLI 验证启动脚本，不读取真实配置、不访问网络、不发送消息。

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const repository = process.cwd();
const temporaryRoots: string[] = [];
const entries = ["proactive-runtime-doctor-cli", "proactive-briefing-cli", "wechat-reminder-dispatcher-cli"];
const envKeys = [
  "PROACTIVE_MODE", "LIVE_PROACTIVE_ENABLE_REAL_READ", "PROACTIVE_DELIVERY_MODE",
  "LIVE_PROACTIVE_ENABLE_WECHAT_SEND", "PROACTIVE_COMMIT", "PROACTIVE_STATE_FILE",
  "PROACTIVE_SEED_FILE", "WECHAT_REMINDER_STATE_FILE", "PROACTIVE_OPENCLAW_PATH",
  "PROACTIVE_REMINDER_LEAD_MINUTES", "PROACTIVE_WECHAT_TARGET", "PROACTIVE_WECHAT_ACCOUNT_ID",
  "PROACTIVE_RUNTIME_ENABLE_LIVE", "PROACTIVE_RUNTIME_SKIP_DOCTOR", "FIXTURE_DOTENV",
];

type Call = { entry: string; origin: string; cwd: string; execArgv: string[]; env: Record<string, string> };

// 清理本测试自行创建的临时项目。
afterEach(() => {
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

// 把路径转换为可直接写入 zsh 配置的单个参数。
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

// 构造带空格的项目及 Node 路径，所有可执行入口均为本测试生成的假程序。
function fixture(compiled: string[] = [], extraConfig = "") {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "proactive runner ")));
  temporaryRoots.push(root);
  for (const directory of ["scripts", "src/live", "dist/runtime/live", "node bin"]) {
    fs.mkdirSync(path.join(root, directory), { recursive: true });
  }
  for (const script of ["run-proactive-launchagent.sh", "run-proactive-loop.sh"]) {
    fs.copyFileSync(path.join(repository, "scripts", script), path.join(root, "scripts", script));
    fs.chmodSync(path.join(root, "scripts", script), 0o755);
  }
  fs.symlinkSync(path.join(repository, "node_modules"), path.join(root, "node_modules"), "dir");
  const node = path.join(root, "node bin", "node executable");
  fs.symlinkSync(process.execPath, node);
  fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}', "utf8");
  fs.writeFileSync(path.join(root, ".env"), "FIXTURE_DOTENV=loaded-from-dotenv\n", "utf8");
  const callsFile = path.join(root, "calls.jsonl");
  fs.writeFileSync(path.join(root, ".env.proactive"), `
PROACTIVE_NODE_PATH=${shellQuote(node)}
PROACTIVE_WECHAT_TARGET='test target'
PROACTIVE_WECHAT_ACCOUNT_ID='test account'
${extraConfig}
`, "utf8");

  // 假 CLI 仅登记启动参数与环境，再返回指定退出码；源码版本包含真实 TS 语法。
  for (const entry of entries) {
    for (const origin of ["source", ...(compiled.includes(entry) ? ["compiled"] : [])]) {
      const source = `
import "dotenv/config";
import fs from "node:fs";
const entry${origin === "source" ? ": string" : ""} = ${JSON.stringify(entry)};
const call = {
  entry, origin: ${JSON.stringify(origin)}, cwd: process.cwd(), execArgv: process.execArgv,
  env: Object.fromEntries(${JSON.stringify(envKeys)}.map(key => [key, process.env[key]])),
};
fs.appendFileSync(process.env.FIXTURE_CALLS, JSON.stringify(call) + "\\n", "utf8");
console.log("fixture stdout " + entry);
console.error("fixture stderr " + entry);
process.exitCode = Number(process.env[entry === "proactive-runtime-doctor-cli" ? "FIXTURE_DOCTOR_EXIT" : "FIXTURE_SEND_EXIT"] || 0);
`;
      const relative = origin === "source" ? `src/live/${entry}.ts` : `dist/runtime/live/${entry}.js`;
      fs.writeFileSync(path.join(root, relative), source, "utf8");
    }
  }

  // 只传入隔离环境，避免测试继承真实发送配置或 Node 预加载设置。
  function run(mode?: string, env: Record<string, string> = {}, loop = false) {
    const script = loop ? "run-proactive-loop.sh" : "run-proactive-launchagent.sh";
    const result = spawnSync("/bin/zsh", [path.join(root, "scripts", script), ...(mode ? [mode] : [])], {
      cwd: os.tmpdir(), encoding: "utf8",
      env: { HOME: root, PATH: "/usr/bin:/bin", PROACTIVE_PROJECT_ROOT: root, FIXTURE_CALLS: callsFile, ...env },
    });
    if (result.error) throw result.error;
    return result;
  }

  // 读取假程序的调用记录，不接触任何真实状态文件。
  function calls(): Call[] {
    return fs.existsSync(callsFile)
      ? fs.readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
      : [];
  }
  return { root, run, calls };
}

describe("proactive runner", () => {
  it.each(["compiled", "source"])("runs all modes through %s entries with gates and doctor intact", origin => {
    const project = fixture(origin === "compiled" ? entries : []);
    for (const mode of ["morning", "evening", "reminder"]) {
      const result = project.run(mode);
      expect(result.status).toBe(0);
      const [doctor, delivery] = project.calls().slice(-2);
      expect(doctor.entry).toBe(entries[0]);
      expect(doctor.env.PROACTIVE_RUNTIME_ENABLE_LIVE).toBe("1");
      expect(delivery.entry).toBe(mode === "reminder" ? entries[2] : entries[1]);
      for (const call of [doctor, delivery]) {
        expect(call.origin).toBe(origin);
        expect(call.cwd).toBe(project.root);
        expect(call.execArgv).toEqual(origin === "source" ? ["--import", "tsx"] : []);
        expect(call.env).toMatchObject({
          PROACTIVE_MODE: mode, LIVE_PROACTIVE_ENABLE_REAL_READ: "1", PROACTIVE_DELIVERY_MODE: "wechat",
          LIVE_PROACTIVE_ENABLE_WECHAT_SEND: "1", PROACTIVE_COMMIT: "1",
          PROACTIVE_WECHAT_TARGET: "test target", PROACTIVE_WECHAT_ACCOUNT_ID: "test account",
          PROACTIVE_STATE_FILE: path.join(project.root, "state/proactive-sent.json"),
          PROACTIVE_SEED_FILE: path.join(project.root, "state/seed-lite.json"),
          WECHAT_REMINDER_STATE_FILE: path.join(project.root, "state/wechat-reminders.json"),
          PROACTIVE_OPENCLAW_PATH: path.join(project.root, ".openclaw/bin/openclaw"),
          FIXTURE_DOTENV: "loaded-from-dotenv",
        });
      }
      expect(delivery.env.PROACTIVE_RUNTIME_ENABLE_LIVE).toBeUndefined();
      if (mode === "reminder") expect(delivery.env.PROACTIVE_REMINDER_LEAD_MINUTES).toBe("45");
    }
  });

  it.each([[entries[0]], [entries[2]]])("selects each entry independently for partial builds: %s", entry => {
    const project = fixture([entry]);
    expect(project.run("reminder").status).toBe(0);
    expect(project.calls().map(call => call.origin)).toEqual(entry === entries[0] ? ["compiled", "source"] : ["source", "compiled"]);
  });

  it("preserves config overrides and paths with spaces while enforcing send gates", () => {
    const project = fixture(entries, `
PROACTIVE_STATE_FILE='custom state/sent.json'
PROACTIVE_SEED_FILE='custom state/seed.json'
WECHAT_REMINDER_STATE_FILE='custom state/queue.json'
PROACTIVE_OPENCLAW_PATH='custom tools/openclaw'
PROACTIVE_REMINDER_LEAD_MINUTES=12
LIVE_PROACTIVE_ENABLE_REAL_READ=0
LIVE_PROACTIVE_ENABLE_WECHAT_SEND=0
PROACTIVE_COMMIT=0
PROACTIVE_DELIVERY_MODE=dry-run
`);
    expect(project.run("reminder").status).toBe(0);
    expect(project.calls()[1].env).toMatchObject({
      PROACTIVE_STATE_FILE: "custom state/sent.json", PROACTIVE_SEED_FILE: "custom state/seed.json",
      WECHAT_REMINDER_STATE_FILE: "custom state/queue.json", PROACTIVE_OPENCLAW_PATH: "custom tools/openclaw",
      PROACTIVE_REMINDER_LEAD_MINUTES: "12", LIVE_PROACTIVE_ENABLE_REAL_READ: "1",
      LIVE_PROACTIVE_ENABLE_WECHAT_SEND: "1", PROACTIVE_COMMIT: "1", PROACTIVE_DELIVERY_MODE: "wechat",
    });
  });

  it.each(["compiled", "source"])("stops when the %s doctor fails, without retry or delivery", origin => {
    const project = fixture(origin === "compiled" ? entries : []);
    const result = project.run("reminder", { FIXTURE_DOCTOR_EXIT: "23" });
    expect(result.status).toBe(23);
    expect(project.calls().map(call => call.entry)).toEqual([entries[0]]);
    expect(result.stdout).toContain(`fixture stdout ${entries[0]}`);
    expect(result.stderr).toContain(`fixture stderr ${entries[0]}`);
  });

  it.each(["compiled", "source"])("preserves %s delivery logs and exit status without retrying source", origin => {
    const project = fixture(origin === "compiled" ? entries : []);
    const result = project.run("reminder", { FIXTURE_SEND_EXIT: "29" });
    expect(result.status).toBe(29);
    expect(project.calls()).toHaveLength(2);
    expect(result.stdout).toContain(`fixture stdout ${entries[2]}`);
    expect(result.stderr).toContain(`fixture stderr ${entries[2]}`);
  });

  it("keeps explicit doctor skipping and the default morning mode", () => {
    const project = fixture(entries);
    expect(project.run(undefined, { PROACTIVE_RUNTIME_SKIP_DOCTOR: "1" }).status).toBe(0);
    expect(project.calls()).toHaveLength(1);
    expect(project.calls()[0].env.PROACTIVE_MODE).toBe("morning");
  });

  it.each(["PROACTIVE_WECHAT_TARGET", "PROACTIVE_WECHAT_ACCOUNT_ID"])("blocks missing %s before running any CLI", key => {
    const project = fixture(entries, `${key}=''`);
    const result = project.run("reminder");
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("不能真实发送微信");
    expect(project.calls()).toEqual([]);
  });

  it("rejects an unknown mode before running any CLI", () => {
    const project = fixture(entries);
    expect(project.run("unknown").status).toBe(1);
    expect(project.calls()).toEqual([]);
  });

  it.each(["0", "29"])("keeps sequential loop scheduling and success-only stamps for exit %s", exitCode => {
    const project = fixture(entries, `
PROACTIVE_LOOP_MODES=morning,evening,reminder
PROACTIVE_LOOP_STAMP_DIR="$PROACTIVE_PROJECT_ROOT/loop stamps"
FIXTURE_SLEEP_COUNT=0
# 固定测试时钟；两轮后正常退出，不向发送任务发送终止信号。
date() {
  case "$1" in
    +%H:%M) print -r -- 08:30 ;;
    +%Y-%m-%d) print -r -- 2026-10-01 ;;
    *) print -r -- 2026-10-01T08:30:00+08:00 ;;
  esac
}
sleep() {
  print -r -- "fixture sleep $1"
  FIXTURE_SLEEP_COUNT=$((FIXTURE_SLEEP_COUNT + 1))
  if [ "$FIXTURE_SLEEP_COUNT" -ge 2 ]; then exit 0; fi
}
`);
    const result = project.run(undefined, { FIXTURE_SEND_EXIT: exitCode }, true);
    expect(result.status).toBe(0);
    expect(project.calls().map(call => call.env.PROACTIVE_MODE)).toEqual(
      exitCode === "0" ? ["reminder", "morning", "reminder"] : ["reminder", "morning", "reminder", "morning"],
    );
    expect(project.calls().every(call => call.env.PROACTIVE_RUNTIME_SKIP_DOCTOR === "1")).toBe(true);
    expect(result.stdout.match(/fixture sleep 60/g)).toHaveLength(2);
    expect(fs.existsSync(path.join(project.root, "loop stamps/morning-2026-10-01.ok"))).toBe(exitCode === "0");
    expect(fs.existsSync(path.join(project.root, "loop stamps/evening-2026-10-01.ok"))).toBe(false);
    if (exitCode !== "0") expect(result.stdout).toContain("proactive loop failed morning");
  });
});
