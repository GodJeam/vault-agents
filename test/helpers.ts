import type { RunnerHost } from "../src/core/provider";
import {
  getEngineConfig,
  migrateSettings,
  type AgentQuestion,
  type FinishInfo,
  type HistoryMap,
  type PluginSettings,
  type StepInfo,
  type StreamCallbacks,
} from "../src/core/types";
import { translate } from "../src/i18n";

export function createMockHost(
  customSettings?: Partial<PluginSettings> & Record<string, unknown>,
  histories: HistoryMap = {}
): RunnerHost {
  const { settings } = migrateSettings(customSettings ?? {});
  return {
    settings,
    histories,
    getHistory: (sid: string) => histories[sid] ?? [],
    getEngineConfig: (engineId: string) => getEngineConfig(settings, engineId),
    getVaultPath: () => "/mock/vault",
    t: (text: string) => translate(settings.language, text),
  };
}

export function createCollector() {
  const sessions: string[] = [];
  const texts: Array<{ text: string; partId: string }> = [];
  const reasonings: Array<{ text: string; partId: string }> = [];
  const steps: StepInfo[] = [];
  const questions: AgentQuestion[][] = [];
  const activities: string[] = [];
  const finishes: FinishInfo[] = [];
  const errors: string[] = [];
  const raws: string[] = [];
  const dones: number[] = [];

  const cb: StreamCallbacks = {
    onSession: (id) => sessions.push(id),
    onText: (text, partId) => texts.push({ text, partId }),
    onReasoning: (text, partId) => reasonings.push({ text, partId }),
    onStep: (step) => steps.push(step),
    onQuestion: (qs) => questions.push(qs),
    onActivity: (act) => activities.push(act),
    onFinish: (info) => finishes.push(info),
    onError: (msg) => errors.push(msg),
    onRaw: (line) => raws.push(line),
    onDone: (code) => dones.push(code),
  };

  return {
    cb,
    sessions,
    texts,
    reasonings,
    steps,
    questions,
    activities,
    finishes,
    errors,
    raws,
    dones,
  };
}

export interface MockDomEl {
  textContent: string;
  classes: Set<string>;
  children: MockDomEl[];
  createDiv: (opts?: { cls?: string; text?: string }) => MockDomEl;
  createSpan: (opts?: { cls?: string; text?: string }) => MockDomEl;
  createEl: (_tag: string, opts?: { cls?: string; text?: string }) => MockDomEl;
  addClass: (c: string) => void;
  removeClass: (c: string) => void;
  toggleClass: (c: string, on: boolean) => void;
  setText: (s: string) => void;
  setAttribute: () => void;
  addEventListener: () => void;
  querySelector: () => null;
  empty: () => void;
}

export function makeMockEl(text = ""): MockDomEl {
  const el: MockDomEl = {
    textContent: text,
    classes: new Set(),
    children: [],
    createDiv(opts) {
      const c = makeMockEl(opts?.text ?? "");
      this.children.push(c);
      return c;
    },
    createSpan(opts) {
      const c = makeMockEl(opts?.text ?? "");
      this.children.push(c);
      return c;
    },
    createEl(_tag, opts) {
      const c = makeMockEl(opts?.text ?? "");
      this.children.push(c);
      return c;
    },
    addClass(c) {
      this.classes.add(c);
    },
    removeClass(c) {
      this.classes.delete(c);
    },
    toggleClass(c, on) {
      if (on) this.classes.add(c);
      else this.classes.delete(c);
    },
    setText(s) {
      this.textContent = s;
    },
    setAttribute() {},
    addEventListener() {},
    querySelector() {
      return null;
    },
    empty() {
      this.children = [];
      this.textContent = "";
    },
  };
  return el;
}
