import esbuild from "esbuild";
import { spawnSync } from "child_process";
import { mkdtempSync, readdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { builtinModules as builtins } from "node:module";

const testDir = "test";
const testEntries = readdirSync(testDir)
  .filter((f) => f.endsWith(".test.ts"))
  .sort()
  .map((f) => join(testDir, f));

if (testEntries.length === 0) {
  console.error("No *.test.ts files found in test/");
  process.exit(1);
}

const tmp = mkdtempSync(join(tmpdir(), "vault-agents-test-"));

try {
  await esbuild.build({
    entryPoints: testEntries,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",
    outdir: tmp,
    outExtension: { ".js": ".cjs" },
    external: [...builtins, ...builtins.map((b) => `node:${b}`)],
    plugins: [
      {
        name: "obsidian-mock",
        setup(build) {
          build.onResolve({ filter: /^obsidian$/ }, () => ({
            path: "obsidian",
            namespace: "obsidian-mock",
          }));
          build.onLoad({ filter: /.*/, namespace: "obsidian-mock" }, () => ({
            contents: `
              module.exports = {
                Notice: class Notice {},
                addIcon: () => {},
                setIcon: () => {},
                App: class App {},
                Component: class Component {
                  constructor() { this._children = new Set(); this._loaded = false; }
                  load() { this._loaded = true; }
                  unload() { this._loaded = false; for (const c of [...this._children]) { this.removeChild(c); } }
                  addChild(c) { this._children.add(c); if (this._loaded && typeof c.load === "function") c.load(); return c; }
                  removeChild(c) { this._children.delete(c); if (typeof c.unload === "function") c.unload(); return c; }
                },
                MarkdownRenderer: { render: () => Promise.resolve() },
                Modal: class Modal {
                  setTitle() { return this; }
                  open() {}
                  close() {}
                },
                Menu: class Menu {
                  addItem(cb) { cb({ setTitle() { return this; }, setChecked() { return this; }, onClick() { return this; } }); return this; }
                  showAtPosition() {}
                  showAtMouseEvent() {}
                },
                SuggestModal: class SuggestModal {},
                ItemView: class ItemView {},
                Plugin: class Plugin {},
                PluginSettingTab: class PluginSettingTab {},
                Setting: class Setting {
                  setName() { return this; }
                  setDesc() { return this; }
                  setHeading() { return this; }
                  setDisabled() { return this; }
                  addText() { return this; }
                  addTextArea() { return this; }
                  addToggle() { return this; }
                  addDropdown() { return this; }
                  addButton() { return this; }
                  addExtraButton() { return this; }
                },
              };
            `,
            loader: "js",
          }));
        },
      },
    ],
    logLevel: "warning",
  });

  const compiled = testEntries.map((entry) =>
    join(tmp, entry.replace(/^test[\\/]/, "").replace(/\.ts$/, ".cjs"))
  );

  const res = spawnSync(process.execPath, ["--test", ...compiled], {
    stdio: "inherit",
    cwd: process.cwd(),
  });
  process.exitCode = res.status ?? 1;
} finally {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}
