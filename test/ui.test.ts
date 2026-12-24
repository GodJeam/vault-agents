import { test } from "node:test";
import * as assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Component, type App } from "obsidian";
import { migrateSettings, type AgentQuestion } from "../src/core/types";
import { redact } from "../src/core/redact";
import { translate } from "../src/i18n";
import { ProviderRegistry } from "../src/core/registry";
import { registerBuiltinProviders } from "../src/providers";
import { neutralizeRemoteMarkdown } from "../src/features/chat/sanitize";
import { formatToolAction, serializeStepDetails } from "../src/features/chat/stepWidget";
import { formatQuestionAnswers } from "../src/features/chat/questionCard";
import { AssistantBubble } from "../src/features/chat/messageBubble";
import {
  AGENT_ICON_IDS,
  AGENT_ICON_SVGS,
  CONDUIT_ICON_ID,
  CONDUIT_ICON_SVG,
  buildAgentSvgMarkup,
  buildConduitColorSvg,
} from "../src/shared/agentIcons";
import { fuzzyMatchScore } from "../src/shared/suggestModals";
import { createMockHost, makeMockEl } from "./helpers";

test("neutralizeRemoteMarkdown blocks remote media but keeps links", () => {
  const markdown = [
    "remote ![a](https://evil.example/a.png)",
    "proto ![b](//evil.example/b.png)",
    'title ![c](https://evil.example/c.png "cap")',
    "angle ![d](<https://evil.example/d.png>)",
    "local ![ok](attachments/local.png)",
    '<img src="https://evil.example/x.png" alt="x">',
    '<video src="https://evil.example/v.mp4"></video>',
    '<audio src="https://evil.example/a.mp3"></audio>',
    '<div style="background: url(https://evil.example/bg.png)">x</div>',
    '<video poster="https://evil.example/p.png"></video>',
    "[ref]: https://evil.example/r.png",
    "![r][ref]",
    "[normal link](https://example.com/page)",
  ].join("\n");

  const out = neutralizeRemoteMarkdown(markdown);
  assert.equal(/evil\.example/.test(out), false);
  assert.equal(out.includes("<img"), false);
  assert.equal(out.includes('src="https://evil'), false);
  assert.ok(out.includes("![ok](attachments/local.png)"));
  assert.ok(out.includes("[normal link](https://example.com/page)"));
});

test("formatToolAction and formatQuestionAnswers format output", () => {
  const tEn = (s: string) => translate("en", s);

  const readFmt = formatToolAction("read", "Note.md", tEn);
  assert.equal(readFmt.label, "Read file");
  assert.equal(readFmt.target, "Note.md");
  assert.equal(readFmt.icon, "file-text");

  const dupFmt = formatToolAction("bash", "bash", tEn);
  assert.equal(dupFmt.label, "Run command");
  assert.equal(dupFmt.target, "");

  const questions: AgentQuestion[] = [
    {
      header: "Style",
      question: "Which tone should be used?",
      options: [{ label: "Formal" }, { label: "Informal" }],
    },
    {
      header: "Language",
      question: "Which language?",
      options: [{ label: "English" }, { label: "Italian" }],
    },
  ];
  const selected = new Map<number, Set<string>>([
    [0, new Set(["Formal"])],
    [1, new Set(["English"])],
  ]);
  const custom = new Map<number, string>([[0, "with academic references"]]);
  const formatted = formatQuestionAnswers(questions, selected, custom, tEn);
  assert.match(formatted, /Here are my answers to your questions:/);
  assert.match(
    formatted,
    /\*\*Style: Which tone should be used\?\*\*: Formal, with academic/
  );
  assert.match(formatted, /\*\*Language: Which language\?\*\*: English/);
});

test("neutralizeRemoteMarkdown preserves code blocks and blocks unquoted/SVG/paren media", () => {
  const md = [
    "```markdown",
    "![example](https://evil.example/inside-code.png)",
    "[ref]: https://evil.example/code-ref.png",
    "```",
    "Inline code `![inline](https://evil.example/inline.png)` stays intact.",
    "Balanced parens ![wiki](https://evil.example/Image_(2026).png)",
    "<object data=https://evil.example/obj.swf></object>",
    "<svg><image href=\"https://evil.example/svg.png\"/></svg>",
    "<video src=https://evil.example/v.mp4></video>",
    "[multiline]:\n  https://evil.example/multi-line-ref.png",
  ].join("\n");

  const out = neutralizeRemoteMarkdown(md);
  assert.ok(out.includes("![example](https://evil.example/inside-code.png)"));
  assert.ok(out.includes("[ref]: https://evil.example/code-ref.png"));
  assert.ok(out.includes("`![inline](https://evil.example/inline.png)`"));
  assert.equal(out.includes("Image_(2026).png"), false);
  assert.equal(out.includes("obj.swf"), false);
  assert.equal(out.includes("svg.png"), false);
  assert.equal(out.includes("v.mp4"), false);
  assert.equal(out.includes("multi-line-ref.png"), false);
});

test("Official SVG agent icons are defined for all providers in original brand colors", () => {
  const host = createMockHost();
  const registry = new ProviderRegistry();
  registerBuiltinProviders(registry, host);
  const runners = registry.getAll();
  assert.ok(runners.length >= 5);
  for (const r of runners) {
    const iconId = r.descriptor.icon;
    assert.ok(iconId && iconId in AGENT_ICON_SVGS, `missing icon SVG for ${r.id}`);
    assert.equal(iconId, AGENT_ICON_IDS[r.id as keyof typeof AGENT_ICON_IDS]);
    const svg = AGENT_ICON_SVGS[iconId];
    assert.equal(svg.includes("<svg"), false);
    assert.equal(svg.includes("currentColor"), false);
    assert.ok(svg.includes("<path"));

    const fullMarkup = buildAgentSvgMarkup(iconId);
    assert.ok(fullMarkup && fullMarkup.startsWith("<svg ") && fullMarkup.endsWith("</svg>"));
  }

  assert.equal(buildAgentSvgMarkup("bot"), null);
  assert.equal(CONDUIT_ICON_ID, "conduit-logo");
  assert.equal(CONDUIT_ICON_SVG.includes("<svg"), false);
  assert.ok(CONDUIT_ICON_SVG.includes('fill="currentColor"'));
  assert.ok(CONDUIT_ICON_SVG.includes("<polygon"));

  const cd1 = buildConduitColorSvg();
  const cd2 = buildConduitColorSvg();
  assert.ok(cd1.startsWith("<svg ") && cd1.endsWith("</svg>"));
  const cdId1 = cd1.match(/id="(va-cd-\d+-top)"/)?.[1];
  const cdId2 = cd2.match(/id="(va-cd-\d+-top)"/)?.[1];
  assert.ok(cdId1 && cdId2 && cdId1 !== cdId2, "Conduit gradient IDs should be unique per render");
  assert.ok(cd1.includes(`fill="url(#${cdId1})"`));
  assert.ok(cd2.includes(`fill="url(#${cdId2})"`));

  const agy1 = buildAgentSvgMarkup(AGENT_ICON_IDS.antigravity) || "";
  const agy2 = buildAgentSvgMarkup(AGENT_ICON_IDS.antigravity) || "";
  const id1 = agy1.match(/id="(va-agy-\d+-m)"/)?.[1];
  const id2 = agy2.match(/id="(va-agy-\d+-m)"/)?.[1];
  assert.ok(id1 && id2 && id1 !== id2, "Antigravity mask IDs should be unique per render");
  assert.ok(agy1.includes(`mask="url(#${id1})"`));
  assert.ok(agy2.includes(`mask="url(#${id2})"`));
});

test("fuzzyMatchScore ranks exact/prefix matches above fuzzy matches and rejects misses", () => {
  const exact = fuzzyMatchScore("sonnet", "anthropic/claude-sonnet-4");
  const fuzzy = fuzzyMatchScore("cs4", "anthropic/claude-sonnet-4");
  assert.ok(exact > fuzzy);
  assert.ok(fuzzy > 0);
  assert.equal(fuzzyMatchScore("gemini gpt", "anthropic/claude-sonnet-4"), -1);

  const migrated = migrateSettings({
    sessionTitles: { ses_1: "Architecture review", bad: 42 },
    autoContinueOnLimit: false,
  } as unknown as Record<string, unknown>);
  assert.deepEqual(migrated.settings.sessionTitles, { ses_1: "Architecture review" });
  assert.equal(migrated.settings.autoContinueOnLimit, false);
});

test("redact and stepWidget redact new key prefixes and tool I/O details", () => {
  const sample =
    "keys: fc-1234567890abcdef tvly-abcdef1234567890 npm_1234567890abcdefghij pypi-1234567890abcdefghij";
  const cleaned = redact(sample);
  assert.equal(cleaned.includes("1234567890"), false);
  assert.ok(cleaned.includes("fc-[REDACTED]"));
  assert.ok(cleaned.includes("tvly-[REDACTED]"));
  assert.ok(cleaned.includes("npm_[REDACTED]"));
  assert.ok(cleaned.includes("pypi-[REDACTED]"));

  const stepDetails = serializeStepDetails(
    {
      id: "step-1",
      tool: "bash",
      title: "curl -H 'Authorization: Bearer secret_token_999999' https://user:pass123@example.com",
      state: "completed",
      input: {
        cmd: "curl https://api.example.com",
        apiKey: "sk-proj-supersecret123456",
      },
      output: "Token: fc-firecrawlsecretkey12345",
    },
    (s) => s
  );
  assert.equal(stepDetails.includes("supersecret123456"), false);
  assert.equal(stepDetails.includes("firecrawlsecretkey12345"), false);
  assert.ok(stepDetails.includes("[REDACTED]"));

  const action = formatToolAction(
    "bash",
    "curl -H 'Authorization: Bearer secret_token_999999' https://user:pass123@example.com",
    (s) => s
  );
  assert.equal(action.target.includes("secret_token_999999"), false);
  assert.equal(action.target.includes("pass123"), false);
});

test("neutralizeRemoteMarkdown preserves reference links while blocking image refs and remote style blocks", () => {
  const md = [
    "Read the [API docs][docs], [guide][], or [home].",
    "Mixed ref: [click][both] and ![tracker][both].",
    "Pure image ref: ![banner][imgref].",
    "<style>@import url('https://evil.example/track.css');</style>",
    "<style>.x { background: url(//evil.example/bg.png); }</style>",
    "<style>.local { color: red; }</style>",
    "",
    "[docs]: https://example.com/docs",
    "[guide]: https://example.com/guide",
    "[home]: https://example.com/home",
    "[both]: https://evil.example/both.png",
    "[imgref]: https://evil.example/banner.png",
  ].join("\n");

  const out = neutralizeRemoteMarkdown(md);
  assert.ok(out.includes("[docs]: https://example.com/docs"));
  assert.ok(out.includes("[guide]: https://example.com/guide"));
  assert.ok(out.includes("[home]: https://example.com/home"));
  assert.ok(out.includes("<style>.local { color: red; }</style>"));
  assert.equal(out.includes("evil.example"), false);
  assert.equal(out.includes("track.css"), false);
  assert.equal(out.includes("bg.png"), false);
  assert.equal(out.includes("both.png"), false);
  assert.equal(out.includes("banner.png"), false);
});

test("AssistantBubble unloads previous MarkdownRenderer child components on re-render", () => {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
  };

  try {
    const parent = new Component() as Component & { _children: Set<Component & { _loaded: boolean }> };
    parent.load();
    const mockApp = { workspace: { getActiveFile: () => null } } as unknown as App;
    const bubble = new AssistantBubble(
      makeMockEl() as unknown as HTMLElement,
      mockApp,
      parent,
      "Agent",
      (s) => s,
      false,
      () => {},
      () => {},
      () => ""
    );

    const flush = () => (bubble as unknown as { flushRender: () => void }).flushRender();
    const seenChildren = new Set<Component & { _loaded: boolean }>();

    for (let i = 1; i <= 5; i++) {
      bubble.setText(`chunk ${i}`);
      flush();
      assert.equal(parent._children.size, 1, "only one active renderChild should remain attached");
      for (const c of parent._children) seenChildren.add(c);
    }

    assert.equal(seenChildren.size, 5, "each render cycle should create a fresh child component");
    const unloadedCount = [...seenChildren].filter((c) => !c._loaded).length;
    assert.equal(unloadedCount, 4, "all 4 previous render children must have been unloaded");

    bubble.finalize();
    assert.equal(parent._children.size, 1);
    const finalChild = [...parent._children][0];
    assert.equal(finalChild._loaded, true);

    parent.unload();
    assert.equal(parent._children.size, 0);
    assert.equal(finalChild._loaded, false, "unloading session component must unload finalized bubble child");
    bubble.dispose();
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  }
});

test("Settings tab and modals use native Obsidian setHeading/setTitle APIs", () => {
  const settingsDir = join("src", "features", "settings");
  const settingsFiles = readdirSync(settingsDir).filter((f) => f.endsWith(".ts"));
  let combinedSettingsSrc = "";
  for (const f of settingsFiles) {
    const src = readFileSync(join(settingsDir, f), "utf8");
    assert.equal(
      /createEl\(["']h[234]["']/.test(src),
      false,
      `${f} should use Setting.setHeading()`
    );
    combinedSettingsSrc += src + "\n";
  }
  assert.ok(combinedSettingsSrc.includes(".setHeading()"));
  const settingsTabSrc = readFileSync(join(settingsDir, "settingsTab.ts"), "utf8");
  assert.ok(settingsTabSrc.includes("hide(): void"));

  const modalsSrc = readFileSync(join("src", "shared", "modals.ts"), "utf8");
  assert.equal(/createEl\(["']h[234]["']/.test(modalsSrc), false, "modals should use Modal.setTitle() and Setting.setHeading()");
  assert.ok(modalsSrc.includes("this.setTitle("));
});

test("AssistantBubble throttles streaming renders and skips redundant finalize re-renders", () => {
  let scheduledTimeouts = 0;
  let lastCallback: (() => void) | null = null;
  const prevWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {
    setTimeout: (fn: () => void) => {
      scheduledTimeouts++;
      lastCallback = fn;
      return scheduledTimeouts;
    },
    setInterval: () => 0,
  };

  try {
    const parent = new Component() as Component & {
      _children: Set<Component & { _loaded: boolean }>;
    };
    parent.load();
    const mockApp = { workspace: { getActiveFile: () => null } } as unknown as App;
    const bubble = new AssistantBubble(
      makeMockEl() as unknown as HTMLElement,
      mockApp,
      parent,
      "Agent",
      (s) => s,
      false,
      () => {},
      () => {},
      () => ""
    );

    // Burst of streaming chunks should schedule only a single throttled render timer
    bubble.setText("Hel");
    bubble.setText("Hello");
    bubble.setText("Hello world");
    assert.equal(scheduledTimeouts, 1, "trailing throttle should schedule once per window");

    // Fire the scheduled render
    assert.ok(lastCallback);
    (lastCallback as () => void)();
    assert.equal(parent._children.size, 1);
    const renderedChild = [...parent._children][0];

    // Identical text and finalize() must skip redundant Markdown re-renders
    bubble.setText("Hello world");
    assert.equal(scheduledTimeouts, 1, "identical text should not reschedule render");
    bubble.finalize();
    assert.equal(parent._children.size, 1);
    assert.equal(
      [...parent._children][0],
      renderedChild,
      "finalize() should not re-render unchanged content"
    );

    bubble.dispose();
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  }
});
