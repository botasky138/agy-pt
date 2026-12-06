import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  collectLatestTelemetry,
  parseTranscriptTelemetry,
  resolveModelWindow
} from "../telemetry-bridge.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

test("1. resolveModelWindow maps Gemini 4, Claude, GPT-5, Qwen, DeepSeek & fallback accurately", () => {
  assert.equal(resolveModelWindow("gemini-4-neon-high"), 1000000);
  assert.equal(resolveModelWindow("gemini-4-argon-high"), 1000000);
  assert.equal(resolveModelWindow("claude-sonnet-4-6"), 200000);
  assert.equal(resolveModelWindow("claude-opus-4-6-1m"), 1000000);
  assert.equal(resolveModelWindow("gpt-5.1"), 400000);
  assert.equal(resolveModelWindow("qwen3-coder"), 256000);
  assert.equal(resolveModelWindow("deepseek-chat"), 128000);
  assert.equal(resolveModelWindow("unknown-model"), 200000);
});

test("2. parseTranscriptTelemetry computes context %, cache temperature, advice & tok/s without NaN", () => {
  const sampleLines = [
    JSON.stringify({ step_index: 1, type: "USER_INPUT", created_at: "2026-11-27T10:00:00Z" }),
    JSON.stringify({
      step_index: 2,
      type: "PLANNER_RESPONSE",
      created_at: "2026-11-27T10:00:04Z",
      model: "gemini-4-neon-high",
      input_tokens: 40000,
      cache_read_tokens: 0,
      output_tokens: 200
    }),
    JSON.stringify({ step_index: 3, type: "GENERIC", created_at: "2026-11-27T10:00:08Z" }),
    JSON.stringify({
      step_index: 4,
      type: "PLANNER_RESPONSE",
      created_at: "2026-11-27T10:00:13Z",
      model: "gemini-4-neon-high",
      input_tokens: 20000,
      cache_read_tokens: 340000,
      output_tokens: 500
    })
  ].join("\n");

  // Hot cache (<60s after lastTurnAtMs)
  const hotNow = Date.parse("2026-11-27T10:00:33Z");
  const hot = parseTranscriptTelemetry(sampleLines, { nowMs: hotNow });
  assert.equal(hot.model, "gemini-4-neon-high");
  assert.equal(hot.windowTokens, 1000000);
  assert.equal(hot.currentContextTokens, 360000);
  assert.equal(hot.usedPct, 36);
  assert.equal(hot.watermark, "ok");
  assert.equal(hot.turns, 2);
  assert.equal(hot.lastOutputTokens, 500);
  assert.equal(hot.lastDurationSec, 5);
  assert.equal(hot.lastTps, 100);
  assert.ok(hot.avgTps > 50 && hot.avgTps < 100);
  assert.equal(hot.cacheTemperature, "hot");
  assert.equal(hot.compactAdvice, "delay_hot_cache");

  // Cold cache (>=300s idle and >=30% of 1M = 300k)
  const coldNow = Date.parse("2026-11-27T10:06:00Z");
  const cold = parseTranscriptTelemetry(sampleLines, { nowMs: coldNow });
  assert.equal(cold.cacheTemperature, "cold");
  assert.equal(cold.compactAdvice, "opportunistic_cold_compact");

  // Critical Claude 200K (>=80% = 160k)
  const claudeLines = [
    JSON.stringify({ step_index: 1, type: "USER_INPUT", created_at: "2026-11-27T11:00:00Z" }),
    JSON.stringify({
      step_index: 2,
      type: "PLANNER_RESPONSE",
      created_at: "2026-11-27T11:00:05Z",
      model: "claude-sonnet-4-6",
      input_tokens: 5000,
      cache_read_tokens: 165000,
      output_tokens: 250
    })
  ].join("\n");
  const claudeSnap = parseTranscriptTelemetry(claudeLines, { nowMs: Date.parse("2026-11-27T11:00:10Z") });
  assert.equal(claudeSnap.windowTokens, 200000);
  assert.equal(claudeSnap.usedPct, 85);
  assert.equal(claudeSnap.watermark, "critical");
  assert.equal(claudeSnap.compactAdvice, "critical_compact");
});

test("3. Perl agy-pt-cdp.pl --dump-telemetry matches telemetry-bridge.mjs output", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-pt-tel-parity-"));
  const convId = "11111111-2222-3333-4444-555555555555";
  const logDir = path.join(tmpDir, convId, ".system_generated", "logs");
  fs.mkdirSync(logDir, { recursive: true });

  const nowIso1 = new Date(Date.now() - 25000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const nowIso2 = new Date(Date.now() - 20000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const nowIso3 = new Date(Date.now() - 12000).toISOString().replace(/\.\d{3}Z$/, "Z");

  fs.writeFileSync(
    path.join(logDir, "transcript.jsonl"),
    [
      JSON.stringify({ step_index: 1, type: "USER_INPUT", created_at: nowIso1 }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        created_at: nowIso2,
        model: "gemini-4-argon-high",
        thinking: "中文测试推理内容",
        input_tokens: 3000,
        cache_read_tokens: 217000,
        output_tokens: 400
      }),
      JSON.stringify({ step_index: 3, type: "SYSTEM_MESSAGE", created_at: nowIso3 }),
      JSON.stringify({
        step_index: 4,
        type: "PLANNER_RESPONSE",
        created_at: nowIso3,
        model: "gemini-4-argon-high",
        input_tokens: 2000,
        cache_read_tokens: 228000,
        output_tokens: 999
      }),
      JSON.stringify({
        step_index: 5,
        type: "PLANNER_RESPONSE",
        created_at: new Date(Date.parse(nowIso3) + 8000).toISOString().replace(/\.\d{3}Z$/, "Z"),
        model: "gemini-4-argon-high",
        input_tokens: 2000,
        cache_read_tokens: 229000,
        output_tokens: 640
      })
    ].join("\n") + "\n",
    "utf8"
  );

  try {
    const nodeSnap = await collectLatestTelemetry({
      brainDir: tmpDir,
      dartDbPath: path.join(tmpDir, "missing.db")
    });

    const perlRes = spawnSync(
      "/usr/bin/perl",
      [
        path.join(REPO_ROOT, "macos", "agy-pt-cdp.pl"),
        "--dump-telemetry",
        "--brain-dir",
        tmpDir,
        "--dart-db",
        path.join(tmpDir, "missing.db")
      ],
      { encoding: "utf8" }
    );
    assert.equal(perlRes.status, 0, `Perl failed: ${perlRes.stderr}`);
    const perlSnap = JSON.parse(perlRes.stdout.trim());

    assert.equal(perlSnap.conversationId, nodeSnap.conversationId);
    assert.equal(perlSnap.model, nodeSnap.model);
    assert.equal(perlSnap.windowTokens, nodeSnap.windowTokens);
    assert.equal(perlSnap.currentContextTokens, nodeSnap.currentContextTokens);
    assert.equal(perlSnap.usedPct, nodeSnap.usedPct);
    assert.equal(perlSnap.watermark, nodeSnap.watermark);
    assert.equal(perlSnap.turns, nodeSnap.turns);
    assert.equal(perlSnap.lastOutputTokens, nodeSnap.lastOutputTokens);
    assert.equal(perlSnap.lastTps, nodeSnap.lastTps);
    assert.equal(perlSnap.avgTps, nodeSnap.avgTps);
    assert.equal(perlSnap.cacheTemperature, nodeSnap.cacheTemperature);
    assert.ok(Math.abs(perlSnap.weightedHitRate - nodeSnap.weightedHitRate) <= 0.001);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("4. periodic-model-picker.js syntax, config default dual halo, and HUD API / cleanup smoke check", () => {
  const pickerSrc = fs.readFileSync(path.join(REPO_ROOT, "periodic-model-picker.js"), "utf8");
  const cfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "periodic-model-config.json"), "utf8"));

  assert.equal(cfg.composerHud?.enabled, true);
  assert.equal(cfg.composerHud?.quotaHaloMode, "dual");
  assert.doesNotThrow(() => new vm.Script(pickerSrc, { filename: "periodic-model-picker.js" }));

  // Minimal DOM mock to verify IIFE mounts public API cleanly and periodicCleanup leaves zero timers
  const listeners = new Map();
  const makeEl = (tag) => {
    const attrs = new Map();
    const children = [];
    const el = {
      tagName: tag.toUpperCase(),
      style: {},
      children,
      childNodes: children,
      isConnected: true,
      parentElement: null,
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      removeAttribute: (k) => attrs.delete(k),
      hasAttribute: (k) => attrs.has(k),
      closest: () => null,
      matches: () => false,
      querySelector: () => null,
      querySelectorAll: () => [],
      appendChild: (c) => {
        c.parentElement = el;
        children.push(c);
        return c;
      },
      insertAdjacentElement: (_pos, c) => {
        children.push(c);
        return c;
      },
      attachShadow: () => ({
        innerHTML: "",
        addEventListener: () => {},
        querySelector: () => null
      }),
      addEventListener: () => {},
      removeEventListener: () => {},
      remove: () => {
        el.isConnected = false;
      },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 100 })
    };
    return el;
  };

  const doc = {
    body: makeEl("body"),
    documentElement: makeEl("html"),
    createElement: makeEl,
    querySelectorAll: () => [],
    addEventListener: (t, fn) => listeners.set(t, fn),
    removeEventListener: (t) => listeners.delete(t)
  };
  const win = {
    location: { protocol: "file:", hostname: "" },
    document: doc,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
    CustomEvent: class CustomEvent {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    }
  };
  const timers = new Set();
  const intervals = new Set();
  const ctx = {
    window: win,
    document: doc,
    Element: class Element {},
    getComputedStyle: () => ({ position: "relative", borderTopLeftRadius: "12px", backgroundColor: "rgb(18,22,30)" }),
    requestAnimationFrame: () => 0,
    setTimeout: (fn, ms) => {
      const id = setTimeout(fn, ms);
      timers.add(id);
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
      clearTimeout(id);
    },
    setInterval: (fn, ms) => {
      const id = setInterval(fn, ms);
      intervals.add(id);
      return id;
    },
    clearInterval: (id) => {
      intervals.delete(id);
      clearInterval(id);
    },
    console
  };
  win.window = win;
  vm.runInNewContext(pickerSrc, ctx);

  assert.equal(win.__agPeriodicPickerBuild, 343);
  const api = win.__ANTIGRAVITY_PERIODIC_API__;
  assert.equal(typeof api.getHudState, "function");
  assert.equal(typeof api.setHudPrefs, "function");
  assert.equal(typeof api.updateTelemetry, "function");
  assert.equal(api.getHudState().prefs.quotaHaloMode, "dual");

  const nextPrefs = api.setHudPrefs({ quotaHaloMode: "auto" });
  assert.equal(nextPrefs.quotaHaloMode, "auto");

  // Trigger cleanup and ensure intervals/timers cleared
  win.__agPeriodicPickerCleanupV30();
  assert.equal(intervals.size, 0, "periodicCleanup must clear all HUD intervals");
  assert.equal(timers.size, 0, "periodicCleanup must clear all pending HUD timers");
});

test("5. Composer HUD mounts inside nearest horizontal flex row to the right of modelBtn wrapper, never inside block wrapper", () => {
  const pickerSrc = fs.readFileSync(path.join(REPO_ROOT, "periodic-model-picker.js"), "utf8");
  const timers = new Set();
  const intervals = new Set();

  class MockElement {
    constructor(tag, styles = {}) {
      this.tagName = tag.toUpperCase();
      this.id = "";
      this.textContent = "";
      this.style = {};
      this._computedStyle = {
        display: "block",
        flexDirection: "row",
        justifyContent: "normal",
        visibility: "visible",
        opacity: "1",
        position: "relative",
        borderTopLeftRadius: "12px",
        borderTopWidth: "0px",
        backgroundColor: "rgb(18,22,30)",
        ...styles
      };
      this._rect = { left: 0, top: 0, width: 400, height: 100 };
      this._attrs = new Map();
      this.children = [];
      this.childNodes = this.children;
      this.parentElement = null;
      this.isConnected = true;
    }

    get previousElementSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx > 0 ? this.parentElement.children[idx - 1] : null;
    }

    setAttribute(k, v) {
      if (k === "id") this.id = String(v);
      this._attrs.set(k, String(v));
    }

    getAttribute(k) {
      if (k === "id" && this.id) return this.id;
      return this._attrs.has(k) ? this._attrs.get(k) : null;
    }

    removeAttribute(k) {
      if (k === "id") this.id = "";
      this._attrs.delete(k);
    }

    hasAttribute(k) {
      return (k === "id" && Boolean(this.id)) || this._attrs.has(k);
    }

    closest(sel) {
      if (typeof sel === "string" && sel.includes("button") && this.tagName === "BUTTON") return this;
      return null;
    }

    matches() {
      return false;
    }

    appendChild(child) {
      if (child.parentElement) {
        const prevIdx = child.parentElement.children.indexOf(child);
        if (prevIdx >= 0) child.parentElement.children.splice(prevIdx, 1);
      }
      child.parentElement = this;
      child.isConnected = this.isConnected;
      this.children.push(child);
      return child;
    }

    insertAdjacentElement(pos, child) {
      if (pos === "afterend" && this.parentElement) {
        if (child.parentElement) {
          const prevIdx = child.parentElement.children.indexOf(child);
          if (prevIdx >= 0) child.parentElement.children.splice(prevIdx, 1);
        }
        const idx = this.parentElement.children.indexOf(this);
        child.parentElement = this.parentElement;
        child.isConnected = this.parentElement.isConnected;
        this.parentElement.children.splice(idx + 1, 0, child);
        return child;
      }
      return this.appendChild(child);
    }

    attachShadow() {
      return {
        innerHTML: "",
        addEventListener: () => {},
        querySelector: () => null
      };
    }

    querySelector(sel) {
      if (typeof sel === "string" && sel.includes("textarea")) {
        const stack = [...this.children];
        while (stack.length) {
          const cur = stack.shift();
          if (cur.tagName === "TEXTAREA") return cur;
          stack.push(...cur.children);
        }
      }
      return null;
    }

    querySelectorAll() {
      return [];
    }

    addEventListener() {}
    removeEventListener() {}

    remove() {
      if (this.parentElement) {
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
      }
      this.parentElement = null;
      this.isConnected = false;
    }

    getBoundingClientRect() {
      return this._rect;
    }
  }

  // Simulate Antigravity 2.0 composer DOM:
  // composerEl (flex-col, has textarea) -> footer (flex-row, space-between) ->
  // toolbarRow (flex-row, justify: normal) -> wrapper2 (block) -> wrapper1 (block) -> modelBtn
  const body = new MockElement("body");
  const html = new MockElement("html");
  const composerEl = new MockElement("div", { display: "flex", flexDirection: "column" });
  composerEl._rect = { left: 375, top: 1078, width: 766, height: 102 };
  const textarea = new MockElement("textarea");
  const footer = new MockElement("div", { display: "flex", flexDirection: "row", justifyContent: "space-between" });
  const toolbarRow = new MockElement("div", { display: "flex", flexDirection: "row", justifyContent: "normal" });
  const wrapper2 = new MockElement("div", { display: "block" });
  const wrapper1 = new MockElement("div", { display: "block" });
  const modelBtn = new MockElement("button", { display: "flex", flexDirection: "row" });
  modelBtn._rect = { left: 409, top: 1124, width: 249, height: 28 };
  modelBtn.setAttribute("aria-label", "Select model, current: Gemini 4 Neon High");
  modelBtn.textContent = "Gemini 4 Neon High";

  body.appendChild(composerEl);
  composerEl.appendChild(textarea);
  composerEl.appendChild(footer);
  footer.appendChild(toolbarRow);
  toolbarRow.appendChild(wrapper2);
  wrapper2.appendChild(wrapper1);
  wrapper1.appendChild(modelBtn);

  const findById = (root, id) => {
    if (root.id === id) return root;
    for (const c of root.children) {
      const hit = findById(c, id);
      if (hit) return hit;
    }
    return null;
  };

  const doc = {
    body,
    documentElement: html,
    createElement: (tag) => new MockElement(tag),
    getElementById: (id) => findById(body, id),
    querySelectorAll: (sel) => (typeof sel === "string" && sel.includes("button") ? [modelBtn] : []),
    addEventListener: () => {},
    removeEventListener: () => {}
  };

  const win = {
    location: { protocol: "file:", hostname: "" },
    document: doc,
    innerWidth: 1440,
    innerHeight: 1200,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
    CustomEvent: class CustomEvent {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    }
  };
  win.window = win;

  const ctx = {
    window: win,
    document: doc,
    Element: MockElement,
    getComputedStyle: (el) => el._computedStyle || {},
    requestAnimationFrame: () => 0,
    setTimeout: (fn, ms) => {
      const id = setTimeout(fn, ms);
      timers.add(id);
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
      clearTimeout(id);
    },
    setInterval: (fn, ms) => {
      const id = setInterval(fn, ms);
      intervals.add(id);
      return id;
    },
    clearInterval: (id) => {
      intervals.delete(id);
      clearInterval(id);
    },
    console
  };

  vm.runInNewContext(pickerSrc, ctx);
  const api = win.__ANTIGRAVITY_PERIODIC_API__;
  api.updateTelemetry({
    turns: 1,
    currentContextTokens: 50000,
    windowTokens: 1000000,
    usedPct: 5,
    watermark: "ok",
    lastTps: 60,
    lastTurnAtMs: Date.now()
  });

  const hudEl = doc.getElementById("ag-pt-composer-hud");
  assert.ok(hudEl, "HUD host element should be mounted");
  assert.equal(hudEl.parentElement, toolbarRow, "HUD must mount inside horizontal flex row, not block wrapper or space-between footer");
  assert.equal(hudEl.previousElementSibling, wrapper2, "HUD must sit directly after wrapper2 inside toolbarRow");
  assert.equal(wrapper1.children.includes(hudEl), false, "HUD must not mount inside block wrapper1");
  assert.equal(wrapper2.children.includes(hudEl), false, "HUD must not mount inside block wrapper2");

  win.__agPeriodicPickerCleanupV30();
  assert.equal(doc.getElementById("ag-pt-composer-hud"), null, "cleanup must remove HUD element");
  assert.equal(intervals.size, 0, "cleanup must clear all intervals");
  assert.equal(timers.size, 0, "cleanup must clear all timers");
});

test("6. Compaction filtering, zero-output exclusion, pendingToolCalls & Node/Perl telemetry parity", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-pt-tel-compact-"));
  const convId = "22222222-3333-4444-5555-666666666666";
  const logDir = path.join(tmpDir, convId, ".system_generated", "logs");
  fs.mkdirSync(logDir, { recursive: true });

  const t0 = Date.now() - 40000;
  const iso = (offsetMs) => new Date(t0 + offsetMs).toISOString().replace(/\.\d{3}Z$/, "Z");

  const compactLines = [
    JSON.stringify({ step_index: 1, type: "USER_INPUT", created_at: iso(0) }),
    JSON.stringify({
      step_index: 2,
      type: "PLANNER_RESPONSE",
      created_at: iso(5000),
      model: "gemini-4-neon-xhigh",
      input_tokens: 10000,
      cache_read_tokens: 490000,
      output_tokens: 500
    }),
    // Zero-output planner step with tool_calls (still awaiting tool result)
    JSON.stringify({
      step_index: 3,
      type: "PLANNER_RESPONSE",
      created_at: iso(10000),
      model: "gemini-4-neon-xhigh",
      input_tokens: 1000,
      cache_read_tokens: 500000,
      output_tokens: 0,
      tool_calls: [{ name: "run_command" }]
    }),
    JSON.stringify({ step_index: 4, type: "GENERIC", created_at: iso(15000) }),
    // Compaction CHECKPOINT should increment compactionCount, set justCompacted=true, and NEVER lower avgTps/lastTps
    JSON.stringify({
      step_index: 5,
      type: "CHECKPOINT",
      created_at: iso(25000),
      input_tokens: 2000,
      cache_read_tokens: 98000,
      output_tokens: 1200
    })
  ];

  // After compaction -> cold cache + justCompacted=true
  fs.writeFileSync(path.join(logDir, "transcript.jsonl"), compactLines.join("\n") + "\n", "utf8");

  try {
    const nodeSnap = await collectLatestTelemetry({
      brainDir: tmpDir,
      dartDbPath: path.join(tmpDir, "missing.db")
    });
    const perlRes = spawnSync(
      "/usr/bin/perl",
      [
        path.join(REPO_ROOT, "macos", "agy-pt-cdp.pl"),
        "--dump-telemetry",
        "--brain-dir",
        tmpDir,
        "--dart-db",
        path.join(tmpDir, "missing.db")
      ],
      { encoding: "utf8" }
    );
    assert.equal(perlRes.status, 0, `Perl failed: ${perlRes.stderr}`);
    const perlSnap = JSON.parse(perlRes.stdout.trim());

    assert.equal(nodeSnap.turns, 2);
    assert.equal(nodeSnap.compactionCount, 1);
    assert.equal(nodeSnap.justCompacted, true);
    assert.equal(nodeSnap.currentContextTokens, 1200);
    assert.equal(nodeSnap.cacheTemperature, "cold");
    assert.equal(nodeSnap.compactAdvice, "none");
    assert.equal(nodeSnap.lastOutputTokens, 500);
    assert.equal(nodeSnap.lastTps, 100);
    assert.equal(nodeSnap.avgTps, 100);
    assert.equal(nodeSnap.pendingToolCalls, 0);
    assert.equal(nodeSnap.awaitingToolResult, false);

    assert.equal(perlSnap.turns, nodeSnap.turns);
    assert.equal(perlSnap.compactionCount, nodeSnap.compactionCount);
    assert.equal(Boolean(perlSnap.justCompacted), nodeSnap.justCompacted);
    assert.equal(perlSnap.currentContextTokens, nodeSnap.currentContextTokens);
    assert.equal(perlSnap.cacheTemperature, nodeSnap.cacheTemperature);
    assert.equal(perlSnap.compactAdvice, nodeSnap.compactAdvice);
    assert.equal(perlSnap.lastOutputTokens, nodeSnap.lastOutputTokens);
    assert.equal(perlSnap.lastTps, nodeSnap.lastTps);
    assert.equal(perlSnap.avgTps, nodeSnap.avgTps);
    assert.equal(perlSnap.pendingToolCalls, nodeSnap.pendingToolCalls);
    assert.equal(Boolean(perlSnap.awaitingToolResult), nodeSnap.awaitingToolResult);

    // Next turn with open tool call
    const openToolLine = JSON.stringify({
      step_index: 6,
      type: "PLANNER_RESPONSE",
      created_at: iso(30000),
      model: "gemini-4-neon-xhigh",
      input_tokens: 5000,
      cache_read_tokens: 95000,
      output_tokens: 250,
      tool_calls: [{ name: "read_file" }, { name: "run_command" }]
    });
    const parsedOpen = parseTranscriptTelemetry([...compactLines, openToolLine].join("\n"), { nowMs: t0 + 35000 });
    assert.equal(parsedOpen.justCompacted, false);
    assert.equal(parsedOpen.pendingToolCalls, 2);
    assert.equal(parsedOpen.awaitingToolResult, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("7. HUD renders <0.1% for tiny 1M occupancy, >100% full red over-limit state, and hides expired cache bar when justCompacted", () => {
  const pickerSrc = fs.readFileSync(path.join(REPO_ROOT, "periodic-model-picker.js"), "utf8");
  const timers = new Set();
  const intervals = new Set();
  let fakeNow = 1796543000000;

  class MockNode {
    constructor(tag, styles = {}) {
      this.tagName = tag.toUpperCase();
      this.id = "";
      this.textContent = "";
      this.style = {};
      this._computedStyle = {
        display: "flex",
        flexDirection: "row",
        justifyContent: "normal",
        visibility: "visible",
        opacity: "1",
        position: "relative",
        borderTopLeftRadius: "12px",
        borderTopWidth: "0px",
        backgroundColor: "rgb(18,22,30)",
        ...styles
      };
      this._attrs = new Map();
      this.children = [];
      this.childNodes = this.children;
      this.parentElement = null;
      this.isConnected = true;
      this.shadowObj = null;
      this._rect = { left: 20, top: 900, width: 420, height: 100 };
    }
    get previousElementSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx > 0 ? this.parentElement.children[idx - 1] : null;
    }
    setAttribute(k, v) {
      if (k === "id") this.id = String(v);
      this._attrs.set(k, String(v));
    }
    getAttribute(k) {
      if (k === "id" && this.id) return this.id;
      return this._attrs.has(k) ? this._attrs.get(k) : null;
    }
    removeAttribute(k) {
      if (k === "id") this.id = "";
      this._attrs.delete(k);
    }
    hasAttribute(k) {
      return (k === "id" && Boolean(this.id)) || this._attrs.has(k);
    }
    closest(sel) {
      if (typeof sel === "string" && sel.includes("button") && this.tagName === "BUTTON") return this;
      return null;
    }
    matches() { return false; }
    appendChild(c) {
      if (c.parentElement) {
        const prev = c.parentElement.children.indexOf(c);
        if (prev >= 0) c.parentElement.children.splice(prev, 1);
      }
      c.parentElement = this;
      c.isConnected = this.isConnected;
      this.children.push(c);
      return c;
    }
    insertAdjacentElement(pos, c) {
      if (pos === "afterend" && this.parentElement) {
        c.parentElement = this.parentElement;
        c.isConnected = this.parentElement.isConnected;
        const idx = this.parentElement.children.indexOf(this);
        this.parentElement.children.splice(idx + 1, 0, c);
        return c;
      }
      return this.appendChild(c);
    }
    attachShadow() {
      this.shadowObj = {
        innerHTML: "",
        _listeners: new Map(),
        addEventListener: (t, fn) => this.shadowObj._listeners.set(t, fn),
        querySelector: () => null
      };
      return this.shadowObj;
    }
    querySelector(sel) {
      const stack = [...this.children];
      while (stack.length) {
        const cur = stack.shift();
        if (typeof sel === "string" && sel.includes("textarea") && cur.tagName === "TEXTAREA") return cur;
        if (typeof sel === "string" && sel.includes("Stop") && cur.tagName === "BUTTON") {
          const aria = cur.getAttribute("aria-label") || "";
          if (/Stop|Cancel|停止|取消生成/i.test(aria) && cur._computedStyle.display !== "none") return cur;
        }
        stack.push(...cur.children);
      }
      return null;
    }
    querySelectorAll() { return []; }
    addEventListener() {}
    removeEventListener() {}
    remove() {
      if (this.parentElement) {
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
      }
      this.parentElement = null;
      this.isConnected = false;
    }
    getBoundingClientRect() { return this._rect; }
  }

  const body = new MockNode("body", { display: "block" });
  const composerEl = new MockNode("div", { display: "flex", flexDirection: "column" });
  const toolbarRow = new MockNode("div", { display: "flex", flexDirection: "row" });
  const modelBtn = new MockNode("button", { display: "flex", flexDirection: "row" });
  modelBtn.setAttribute("aria-label", "Select model, current: Gemini 4 Neon High");
  modelBtn.textContent = "Gemini 4 Neon High";
  const stopBtn = new MockNode("button", { display: "none" });
  stopBtn.setAttribute("aria-label", "Stop generation");
  const respNode = new MockNode("div");
  respNode.setAttribute("aria-label", "Agent response");
  respNode.textContent = "Initial streaming text content";

  composerEl.appendChild(new MockNode("textarea"));
  composerEl.appendChild(toolbarRow);
  toolbarRow.appendChild(modelBtn);
  composerEl.appendChild(stopBtn);
  body.appendChild(respNode);
  body.appendChild(composerEl);

  const findById = (root, id) => {
    if (root.id === id) return root;
    for (const c of root.children) {
      const hit = findById(c, id);
      if (hit) return hit;
    }
    return null;
  };

  const doc = {
    body,
    documentElement: new MockNode("html"),
    createElement: (tag) => new MockNode(tag),
    getElementById: (id) => findById(body, id),
    querySelectorAll: (sel) => {
      if (typeof sel === "string" && sel.includes("button")) return [modelBtn];
      if (typeof sel === "string" && sel.includes("Agent response")) return [respNode];
      return [];
    },
    addEventListener: () => {},
    removeEventListener: () => {}
  };
  const win = {
    location: { protocol: "file:", hostname: "" },
    document: doc,
    innerWidth: 1440,
    innerHeight: 1000,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } }
  };
  win.window = win;

  const intervalCbs = [];
  class FakeDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(fakeNow);
      else super(...args);
    }
    static now() { return fakeNow; }
  }

  vm.runInNewContext(pickerSrc, {
    window: win,
    document: doc,
    Element: MockNode,
    Date: FakeDate,
    getComputedStyle: (el) => el._computedStyle || {},
    requestAnimationFrame: (fn) => {
      const id = setTimeout(() => {
        timers.delete(id);
        fn(Date.now());
      }, 0);
      timers.add(id);
      return id;
    },
    cancelAnimationFrame: (id) => {
      timers.delete(id);
      clearTimeout(id);
    },
    setTimeout: (fn, ms) => {
      const id = setTimeout(() => {
        timers.delete(id);
        fn();
      }, ms);
      timers.add(id);
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); clearTimeout(id); },
    setInterval: (fn, ms) => { intervalCbs.push(fn); const id = setInterval(fn, ms); intervals.add(id); return id; },
    clearInterval: (id) => { intervals.delete(id); clearInterval(id); },
    console
  });

  const api = win.__ANTIGRAVITY_PERIODIC_API__;
  try {
    // 7a. Tiny occupancy on 1M window (<0.1%) + justCompacted hides TTL progress bar in popover
    api.updateTelemetry({
      turns: 1,
      currentContextTokens: 400,
      windowTokens: 1000000,
      usedPct: 0,
      watermark: "ok",
      justCompacted: true,
      cacheTemperature: "cold",
      compactAdvice: "none",
      lastTurnAtMs: fakeNow
    });

    const hudHost = doc.getElementById("ag-pt-composer-hud");
    assert.ok(hudHost?.shadowObj?.innerHTML.includes("&lt;0.1%") || hudHost?.shadowObj?.innerHTML.includes("<0.1%"));

    // Open popover and confirm justCompacted text + omitted second progress bar
    const hudClick = hudHost.shadowObj._listeners.get("click");
    hudClick({
      target: {
        closest: () => ({ getAttribute: () => "toggle" }),
        __proto__: MockNode.prototype
      },
      preventDefault() {},
      stopPropagation() {}
    });
    const popHost = doc.getElementById("ag-pt-composer-popover");
    const popHtmlCompact = popHost.shadowObj.innerHTML;
    assert.ok(popHtmlCompact.includes("刚完成压缩"), "popover should show post-compact notice");
    assert.equal((popHtmlCompact.match(/class="bar"/g) || []).length, 1, "expired TTL bar should be hidden right after compaction");

    // 7b. Over-limit (>100%) renders full red ring + "已超限"
    api.updateTelemetry({
      turns: 12,
      currentContextTokens: 215000,
      windowTokens: 200000,
      usedPct: 107.5,
      watermark: "critical",
      justCompacted: false,
      lastTurnAtMs: fakeNow
    });
    const hudHtmlOver = hudHost.shadowObj.innerHTML;
    assert.ok(hudHtmlOver.includes("108%"), "chip should show uncapped over-limit percentage");
    assert.ok(hudHtmlOver.includes("#ef4444"), "over-limit chip should render red ring & label");
    assert.ok(popHost.shadowObj.innerHTML.includes("已超限"), "popover should warn over-limit");

    // 8. Pure read-only 90s silent stream stall detection (only when NOT awaiting tool result)
    stopBtn._computedStyle.display = "flex";
    const tick = intervalCbs[intervalCbs.length - 1];
    assert.equal(typeof tick, "function", "HUD 1s interval callback should exist");

    // Start streaming while awaiting tool result -> 120s must NOT trigger stall
    api.updateTelemetry({
      turns: 12,
      currentContextTokens: 50000,
      windowTokens: 200000,
      usedPct: 25,
      watermark: "ok",
      lastTurnAtMs: fakeNow,
      lastStepAtMs: fakeNow,
      awaitingToolResult: true,
      pendingToolCalls: 1
    });
    tick();
    fakeNow += 120000;
    tick();
    assert.equal(api.getHudState().streaming.stalled, false, "tool execution must never false-trigger silent stall");

    // Now planner phase without pending tool calls: after >= 90s silence -> gentle amber stall chip
    api.updateTelemetry({
      turns: 12,
      currentContextTokens: 50000,
      windowTokens: 200000,
      usedPct: 25,
      watermark: "ok",
      lastTurnAtMs: fakeNow,
      lastStepAtMs: fakeNow,
      awaitingToolResult: false,
      pendingToolCalls: 0
    });
    tick();
    assert.equal(api.getHudState().streaming.stalled, false);
    fakeNow += 95000;
    tick();
    const st = api.getHudState().streaming;
    assert.equal(st.stalled, true, "95s silence with visible Stop and no pending tools must show read-only stall");
    assert.ok(st.stalledSec >= 95);
    assert.ok(hudHost.shadowObj.innerHTML.includes("⚠ 断流 01:35"), "amber stall chip must appear in HUD");
    assert.ok(popHost.shadowObj.innerHTML.includes("疑似静默断流 (01:35)"), "popover should show read-only stall hint");

    // Advancing text clears stall immediately
    respNode.textContent += " new streamed tokens";
    tick();
    assert.equal(api.getHudState().streaming.stalled, false, "new streamed text must clear stall");

    // Or hiding Stop clears stall
    fakeNow += 100000;
    tick();
    assert.equal(api.getHudState().streaming.stalled, true);
    stopBtn._computedStyle.display = "none";
    tick();
    assert.equal(api.getHudState().streaming.stalled, false, "hiding stop button must clear stall");
  } finally {
    win.__agPeriodicPickerCleanupV30();
    assert.equal(intervals.size, 0, "cleanup must clear all intervals");
    assert.equal(timers.size, 0, "cleanup must clear all timers");
  }
});

test("8. End-to-end View Usage parses Hans v0.5.6 split '% 可用' nodes, Argon Weekly Limit, 2.38.0 '/btw' aria-label, and mounts dual/single composer halo", async () => {
  const pickerSrc = fs.readFileSync(path.join(REPO_ROOT, "periodic-model-picker.js"), "utf8");
  const timers = new Set();
  const intervals = new Set();

  class MockNode {
    constructor(nodeType, tagOrVal) {
      this.nodeType = nodeType;
      if (nodeType === 3) {
        this.nodeValue = String(tagOrVal || "");
        this.textContent = this.nodeValue;
      } else {
        this.tagName = String(tagOrVal || "div").toUpperCase();
        this.id = "";
        this._computedStyle = {
          display: "flex",
          flexDirection: "row",
          justifyContent: "normal",
          visibility: "visible",
          opacity: "1",
          position: "relative",
          borderTopLeftRadius: "12px",
          borderTopWidth: "0px",
          backgroundColor: "rgb(18,22,30)"
        };
      }
      this._attrs = new Map();
      this.style = {};
      this.children = [];
      this.childNodes = [];
      this.parentElement = null;
      this.parentNode = null;
      this.isConnected = true;
      this.shadowObj = null;
      this._rect = { left: 20, top: 800, width: 420, height: 96 };
      this._listeners = new Map();
    }
    get textContent() {
      if (this.nodeType === 3) return this.nodeValue;
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(v) {
      if (this.nodeType === 3) {
        this.nodeValue = String(v || "");
      } else {
        this.children = [];
        this.childNodes = [];
        if (v !== undefined && v !== null && String(v) !== "") {
          this.appendChild(new MockNode(3, String(v)));
        }
      }
    }
    get previousElementSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx > 0 ? this.parentElement.children[idx - 1] : null;
    }
    get firstElementChild() { return this.children[0] || null; }
    setAttribute(k, v) {
      if (k === "id") this.id = String(v);
      this._attrs.set(k, String(v));
    }
    getAttribute(k) {
      if (k === "id" && this.id) return this.id;
      return this._attrs.has(k) ? this._attrs.get(k) : null;
    }
    removeAttribute(k) {
      if (k === "id") this.id = "";
      this._attrs.delete(k);
    }
    hasAttribute(k) { return (k === "id" && Boolean(this.id)) || this._attrs.has(k); }
    closest(sel) {
      if (typeof sel !== "string") return null;
      const parts = sel.split(",").map((s) => s.trim()).filter(Boolean);
      let cur = this;
      while (cur && cur.nodeType === 1) {
        for (const p of parts) {
          if (p === "button" && cur.tagName === "BUTTON") return cur;
          if (p.startsWith("#") && cur.id === p.slice(1)) return cur;
          const attr = p.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
          if (attr) {
            const val = cur.getAttribute(attr[1]);
            if (val !== null && (attr[2] === undefined || val === attr[2])) return cur;
          }
        }
        cur = cur.parentElement;
      }
      return null;
    }
    matches(sel) { return this.closest(sel) === this; }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode || cur.parentElement;
      }
      return false;
    }
    appendChild(c) {
      if (c.parentNode) {
        const idxN = c.parentNode.childNodes.indexOf(c);
        if (idxN >= 0) c.parentNode.childNodes.splice(idxN, 1);
        const idxE = c.parentNode.children.indexOf(c);
        if (idxE >= 0) c.parentNode.children.splice(idxE, 1);
      }
      c.parentNode = this;
      c.parentElement = this.nodeType === 1 ? this : null;
      c.isConnected = this.isConnected;
      this.childNodes.push(c);
      if (c.nodeType === 1) this.children.push(c);
      return c;
    }
    insertAdjacentElement(pos, c) {
      if (pos === "afterend" && this.parentElement) {
        c.parentNode = this.parentElement;
        c.parentElement = this.parentElement;
        c.isConnected = this.parentElement.isConnected;
        const idx = this.parentElement.children.indexOf(this);
        this.parentElement.children.splice(idx + 1, 0, c);
        this.parentElement.childNodes.push(c);
        return c;
      }
      return this.appendChild(c);
    }
    attachShadow() {
      this.shadowObj = {
        innerHTML: "",
        addEventListener: () => {},
        querySelector: () => null,
        querySelectorAll: () => []
      };
      return this.shadowObj;
    }
    querySelectorAll(sel) {
      const out = [];
      const parts = String(sel || "").split(",").map((s) => s.trim()).filter(Boolean);
      const stack = [...this.children];
      while (stack.length) {
        const cur = stack.shift();
        for (const p of parts) {
          if (p === "path" && cur.tagName === "PATH") { out.push(cur); break; }
          if (p === "svg" && cur.tagName === "SVG") { out.push(cur); break; }
          if (p === "button" && cur.tagName === "BUTTON") { out.push(cur); break; }
          if (p === "textarea" && cur.tagName === "TEXTAREA") { out.push(cur); break; }
          const attr = p.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
          if (attr) {
            const val = cur.getAttribute(attr[1]);
            if (val !== null && (attr[2] === undefined || val === attr[2])) { out.push(cur); break; }
          }
        }
        stack.push(...cur.children);
      }
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    addEventListener(t, fn) {
      if (!this._listeners.has(t)) this._listeners.set(t, []);
      this._listeners.get(t).push(fn);
    }
    removeEventListener(t, fn) {
      const arr = this._listeners.get(t);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    }
    dispatchEvent(evt) {
      const arr = this._listeners.get(evt?.type) || [];
      for (const fn of arr) fn.call(this, evt);
      return true;
    }
    remove() {
      if (this.parentElement) {
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
        const idxN = this.parentElement.childNodes.indexOf(this);
        if (idxN >= 0) this.parentElement.childNodes.splice(idxN, 1);
      }
      this.parentElement = null;
      this.parentNode = null;
      this.isConnected = false;
    }
    getBoundingClientRect() { return this._rect; }
  }

  const el = (tag, styles = {}) => {
    const n = new MockNode(1, tag);
    Object.assign(n._computedStyle, styles);
    return n;
  };
  const txt = (v) => new MockNode(3, v);

  const body = el("body", { display: "block" });
  const composerEl = el("div", { display: "flex", flexDirection: "column" });
  const toolbarRow = el("div", { display: "flex", flexDirection: "row" });
  const modelBtn = el("button");
  modelBtn.setAttribute("aria-label", "选择模型，当前：编排器 Gemini 4 Neon 极高. 适用于 /btw 和本轮结束后发送的消息");
  modelBtn.textContent = "编排器 Gemini 4 Neon 极高";
  composerEl.appendChild(el("textarea"));
  composerEl.appendChild(toolbarRow);
  toolbarRow.appendChild(modelBtn);
  body.appendChild(composerEl);

  // Native dropdown menu + View Usage popover (Hans v0.5.6 split text nodes + Argon Weekly Limit)
    const nativeMenu = el("div");
  nativeMenu.setAttribute("role", "menu");
  nativeMenu._rect = { left: 20, top: 200, width: 280, height: 320 };
  for (const label of ["Gemini 4 Hydrogen 极高", "Gemini 4 Neon 极高", "Gemini 4 Argon 高", "Claude Opus 5.5 高"]) {
    const mi = el("div");
    mi.setAttribute("role", "menuitem");
    mi._rect = { left: 24, top: 210, width: 260, height: 32 };
    mi.appendChild(el("span"));
    mi.firstElementChild.textContent = label;
    nativeMenu.appendChild(mi);
  }
  const usageRow = el("div");
  usageRow.setAttribute("role", "menuitem");
  usageRow.setAttribute("aria-controls", "usage-pop-1");
  usageRow._rect = { left: 24, top: 450, width: 260, height: 32 };
  usageRow.textContent = "查看用量";
  nativeMenu.appendChild(usageRow);

  const usagePop = el("div");
  usagePop.id = "usage-pop-1";
  usagePop._rect = { left: 310, top: 200, width: 320, height: 420 };
  const addLine = (...parts) => {
    const d = el("div");
    for (const p of parts) {
      if (typeof p === "string") d.appendChild(txt(p));
      else d.appendChild(p);
    }
    usagePop.appendChild(d);
  };
  addLine("Gemini 模型");
  addLine("周额度");
  addLine("85", "% 可用");
  addLine("5天12小时后重置");
  addLine("5 小时限额");
  addLine("100", "% 可用");
  addLine("4小时30分钟后重置");
  addLine("本组包含的模型：Gemini 4 Neon、Gemini 4 Hydrogen");
  addLine("Claude 和 GPT 模型");
  addLine("周额度");
  addLine("100", "% 可用");
  addLine("5 小时限额");
  addLine("90", "% 可用");
  addLine("Gemini 4 Argon 周额度");
  addLine("40", "% 可用");
  addLine("5天后重置");
  addLine("可用 AI 积分：0");

  body.appendChild(nativeMenu);
  body.appendChild(usagePop);

  const findById = (root, id) => {
    if (root.id === id) return root;
    for (const c of root.children) {
      const hit = findById(c, id);
      if (hit) return hit;
    }
    return null;
  };

  const docListeners = new Map();
  const doc = {
    body,
    head: el("head"),
    documentElement: el("html"),
    createElement: (tag) => el(tag),
    getElementById: (id) => findById(body, id),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    addEventListener: (t, fn) => {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
    removeEventListener: (t, fn) => {
      const arr = docListeners.get(t);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    }
  };

  const savedStore = {};
  const win = {
    location: { protocol: "file:", hostname: "" },
    document: doc,
    innerWidth: 1440,
    innerHeight: 1000,
    localStorage: {
      getItem: (k) => (k in savedStore ? savedStore[k] : null),
      setItem: (k, v) => { savedStore[k] = String(v); },
      removeItem: (k) => { delete savedStore[k]; }
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    MouseEvent: class MouseEvent { constructor(type) { this.type = type; } },
    KeyboardEvent: class KeyboardEvent { constructor(type, init) { this.type = type; this.key = init?.key; } }
  };
  win.window = win;

  vm.runInNewContext(pickerSrc, {
    window: win,
    document: doc,
    Element: MockNode,
    MutationObserver: class MutationObserver {
      observe() {}
      disconnect() {}
    },
    getComputedStyle: (n) => n._computedStyle || {},
    requestAnimationFrame: (fn) => {
      const id = setTimeout(() => {
        timers.delete(id);
        fn(Date.now());
      }, 0);
      timers.add(id);
      return id;
    },
    cancelAnimationFrame: (id) => {
      timers.delete(id);
      clearTimeout(id);
    },
    setTimeout: (fn, ms) => {
      const id = setTimeout(() => {
        timers.delete(id);
        fn();
      }, ms);
      timers.add(id);
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); clearTimeout(id); },
    setInterval: (fn, ms) => { const id = setInterval(fn, ms); intervals.add(id); return id; },
    clearInterval: (id) => { intervals.delete(id); clearInterval(id); },
    console
  });

  const api = win.__ANTIGRAVITY_PERIODIC_API__;
  try {
    usageRow.setAttribute("aria-expanded", "true");
    // Fire pointerdown/click capture on modelBtn -> picker hooks open nativeMenu and schedules probeUsage
    for (const fn of docListeners.get("click") || []) {
      fn({
        target: modelBtn,
        shiftKey: false,
        button: 0,
        preventDefault() {},
        stopPropagation() {},
        stopImmediatePropagation() {}
      });
    }
    await new Promise((r) => setTimeout(r, 120));
    await api.refreshUsage();
    await new Promise((r) => setTimeout(r, 60));

    const snap = api.getRegistrySnapshot();
    const pools = snap?.usage?.pools || [];
    assert.equal(pools.length, 3, "should parse 3 usage pools including Gemini 4 Argon 周额度");

    const geminiPool = pools.find((p) => /gemini.*模型|gemini/i.test(p.title) && !/argon/i.test(p.title));
    const claudePool = pools.find((p) => /claude/i.test(p.title));
    const argonPool = pools.find((p) => /argon/i.test(p.title));

    assert.equal(geminiPool?.weekly?.pct, 85);
    assert.equal(geminiPool?.fiveHour?.pct, 100);
    assert.ok(geminiPool?.weekly?.resetText?.includes("5天12小时后重置"));

    assert.equal(claudePool?.weekly?.pct, 100, "Argon must NOT overwrite Claude & GPT weekly quota");
    assert.equal(claudePool?.fiveHour?.pct, 90);

    assert.equal(argonPool?.weekly?.pct, 40, "Gemini 4 Argon 周额度 must parse as its own weekly pool");
    assert.equal(argonPool?.fiveHour, null);

    // Check composer dual-ring halo for Orchestrator Gemini 4 Neon Extra High with /btw suffix
    api.setHudPrefs({ quotaHaloMode: "dual" });
    const haloEl = composerEl.querySelector('[data-agy-pt-halo="1"]');
    assert.ok(haloEl, "composer dual-ring halo must mount");
    assert.equal((haloEl.shadowObj ? haloEl.shadowObj.innerHTML : haloEl.innerHTML).match(/<path\b/g)?.length, 2, "dual-pool Orchestrator Neon must render 2 rings");

    // Switch button aria-label to English 2.38.0 single-pool Argon with Applies to /btw suffix
    modelBtn.setAttribute("aria-label", "Select model, current: Gemini 4 Argon High. Applies to /btw and messages sent after this turn");
    api.setHudPrefs({ quotaHaloTone: "semantic" });
    const singleHalo = composerEl.querySelector('[data-agy-pt-halo="1"]');
    assert.equal(singleHalo.innerHTML.match(/<path\b/g)?.length, 1, "single-pool Argon must render 1 ring");
    assert.ok(singleHalo.innerHTML.includes("40 60"), "Argon halo must reflect 40% weekly quota");
  } finally {
    win.__agPeriodicPickerCleanupV30();
    assert.equal(intervals.size, 0, "cleanup must clear all intervals");
    assert.equal(timers.size, 0, "cleanup must clear all timers");
  }
});

test("9. agy-dart detects Antigravity 2.38.0 /compact + CHECKPOINT, clears stale errors/oscillations, and restores refresh button", async () => {
  const { isSlashCompactText, analyzeTranscriptCache } = await import(
    pathToFileURL(path.join(REPO_ROOT, "vendor/agy-dart/context/lib/cache-analyzer.js")).href
  );
  const { getCacheDiagPayload, refreshWallClockTtl } = await import(
    pathToFileURL(path.join(REPO_ROOT, "vendor/agy-dart/sidecars/dashboard/server.mjs")).href
  );

  // 1. <USER_REQUEST> /compact unwrapping vs prose rejection
  assert.equal(
    isSlashCompactText("<USER_REQUEST>\n/compact \n</USER_REQUEST>\n<ADDITIONAL_METADATA>"),
    true,
    "must unwrap <USER_REQUEST> around /compact"
  );
  assert.equal(
    isSlashCompactText("<USER_REQUEST>\n看到一个说法，对话满 15 轮输入/compact 压缩日志\n</USER_REQUEST>"),
    false,
    "must NOT match prose mentioning /compact"
  );

  // 2. Post-compaction state immediately after /compact + CHECKPOINT (before next PLANNER_RESPONSE)
  const baseMs = Date.parse("2026-12-06T08:00:00Z");
  const iso = (s) => new Date(baseMs + s * 1000).toISOString();
  const preCompactSteps = [
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      created_at: iso(0),
      model: "gemini-4-hydrogen-high",
      input_tokens: 4000,
      cache_read_tokens: 337593,
      output_tokens: 300,
      tool_calls: [{ name: "run_command", arguments: { CommandLine: "node --test tests/other.test.mjs" } }]
    },
    {
      step_index: 2,
      type: "GENERIC",
      created_at: iso(2),
      content: "Exit code: 1\nError: old failure in tests/other.test.mjs"
    },
    // Oscillate edits & fails on target file (2 fail cycles -> oscCount = 2 -> warn/critical)
    {
      step_index: 3,
      type: "PLANNER_RESPONSE",
      created_at: iso(5),
      model: "gemini-4-hydrogen-high",
      input_tokens: 2000,
      cache_read_tokens: 339593,
      output_tokens: 200,
      tool_calls: [
        { name: "edit_file", arguments: { TargetFile: "tests/hud-and-telemetry.test.mjs" } },
        { name: "run_command", arguments: { CommandLine: "node --test tests/hud-and-telemetry.test.mjs" } }
      ]
    },
    { step_index: 4, type: "GENERIC", created_at: iso(6), content: "Edited" },
    { step_index: 5, type: "GENERIC", created_at: iso(7), content: "Exit code: 1\nFAIL tests/hud-and-telemetry.test.mjs" },
    {
      step_index: 6,
      type: "PLANNER_RESPONSE",
      created_at: iso(10),
      model: "gemini-4-hydrogen-high",
      input_tokens: 2000,
      cache_read_tokens: 339593,
      output_tokens: 200,
      tool_calls: [
        { name: "edit_file", arguments: { TargetFile: "tests/hud-and-telemetry.test.mjs" } },
        { name: "run_command", arguments: { CommandLine: "node --test tests/hud-and-telemetry.test.mjs" } }
      ]
    },
    { step_index: 7, type: "GENERIC", created_at: iso(11), content: "Edited" },
    { step_index: 8, type: "GENERIC", created_at: iso(12), content: "Exit code: 1\nFAIL tests/hud-and-telemetry.test.mjs" }
  ];

  // Passing run on target file even while tests/other.test.mjs failure stays in checkSlots
  const afterSpecificPass = analyzeTranscriptCache(
    [
      ...preCompactSteps,
      {
        step_index: 9,
        type: "PLANNER_RESPONSE",
        created_at: iso(15),
        model: "gemini-4-hydrogen-high",
        input_tokens: 2000,
        cache_read_tokens: 339593,
        output_tokens: 200,
        tool_calls: [{ name: "run_command", arguments: { CommandLine: "node --test tests/hud-and-telemetry.test.mjs" } }]
      },
      { step_index: 10, type: "GENERIC", created_at: iso(16), content: "Exit code: 0\npass 8\nfail 0" }
    ],
    { nowMs: baseMs + 20_000 }
  );
  assert.equal(
    afterSpecificPass.loopWatch.editFailOscillations,
    0,
    "passing tests/hud-and-telemetry.test.mjs must clear its fileOscState even if unrelated test failure remains"
  );

  // Now simulate /compact + CHECKPOINT right after failing turn
  const compactedSteps = [
    ...preCompactSteps,
    {
      step_index: 11,
      type: "USER_INPUT",
      created_at: iso(20),
      content: "<USER_REQUEST>\n/compact \n</USER_REQUEST>"
    },
    {
      step_index: 12,
      type: "CHECKPOINT",
      created_at: iso(22),
      input_tokens: 386037,
      cache_read_tokens: 0,
      output_tokens: 5211,
      content: "# Resuming from a compaction\n\nSummary text."
    }
  ];

  const atCompactDiag = analyzeTranscriptCache(compactedSteps, { nowMs: baseMs + 25_000 });
  assert.equal(atCompactDiag.justCompacted, true);
  assert.equal(atCompactDiag.compactionCount, 1, "must NOT double-count /compact + CHECKPOINT");
  assert.equal(atCompactDiag.currentContextTokens, 5211, "must use CHECKPOINT output summary tokens (~5.2k), not 341k/386k");
  assert.equal(atCompactDiag.cacheTemperature, "cold");
  assert.equal(atCompactDiag.ttlStatus, "cold");
  assert.equal(atCompactDiag.ttlRemainingSec, null);
  assert.equal(atCompactDiag.watermark, "ok");
  assert.equal(atCompactDiag.compactAdvice, "none");
  assert.equal(atCompactDiag.loopWatch.editFailOscillations, 0, "compaction must clear pre-compaction file oscillations");
  assert.equal(atCompactDiag.checkStatus.unresolvedFailures.length, 0, "compaction must clear pre-compaction failed checkSlots");

  // refreshWallClockTtl must keep justCompacted cold state
  const refreshedAtCompact = refreshWallClockTtl(atCompactDiag);
  assert.equal(refreshedAtCompact.justCompacted, true);
  assert.equal(refreshedAtCompact.ttlStatus, "cold");
  assert.equal(refreshedAtCompact.ttlRemainingSec, null);
  assert.equal(refreshedAtCompact.cacheTemperature, "cold");
  assert.equal(refreshedAtCompact.compactAdvice, "none");

  // Appending next PLANNER_RESPONSE closes compaction cleanly
  const afterResumeDiag = analyzeTranscriptCache(
    [
      ...compactedSteps,
      {
        step_index: 13,
        type: "PLANNER_RESPONSE",
        created_at: iso(30),
        model: "gemini-4-neon-xhigh",
        input_tokens: 32752,
        cache_read_tokens: 0,
        output_tokens: 900
      }
    ],
    { nowMs: baseMs + 35_000 }
  );
  assert.equal(afterResumeDiag.justCompacted, false);
  assert.equal(afterResumeDiag.compactionCount, 1, "compactionCount must remain 1 on resumed turn");
  assert.equal(afterResumeDiag.currentContextTokens, 32752);

  // 3. Dashboard refresh button markup + getCacheDiagPayload forceRefresh acceptance
  const dashHtml = fs.readFileSync(path.join(REPO_ROOT, "vendor/agy-dart/sidecars/dashboard/index.html"), "utf8");
  assert.match(dashHtml, /id="refresh-btn"/);
  assert.match(dashHtml, /onclick="refreshData\(true\)"/);
  assert.match(dashHtml, /id="refresh-icon"/);

  const forcedRes = getCacheDiagPayload({ scope: "conversation", forceRefresh: true });
  assert.equal(forcedRes.ok, true);
});
