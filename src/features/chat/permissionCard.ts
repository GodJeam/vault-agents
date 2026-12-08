import { setIcon } from "obsidian";
import type { PermissionRequest, PermissionRequestOption } from "../../core/types";
import { redact } from "../../core/redact";
import { formatToolAction } from "./stepWidget";

export interface PermissionCardHandle {
  cancel: () => void;
}

function isAllowOption(opt: PermissionRequestOption): boolean {
  return /^allow/i.test(opt.kind || "") || /^allow/i.test(opt.optionId);
}

function isRejectOption(opt: PermissionRequestOption): boolean {
  return (
    /^reject|^deny/i.test(opt.kind || "") ||
    /^reject|^deny/i.test(opt.optionId)
  );
}

function localizeOptionLabel(
  opt: PermissionRequestOption,
  t: (s: string) => string
): string {
  const raw = (opt.label || opt.optionId || "").trim();
  if (/^allow always$/i.test(raw) || opt.kind === "allow_always") {
    return t("Allow always");
  }
  if (/^allow( once)?$/i.test(raw)) return t("Allow");
  if (/^(deny|reject)( once)?$/i.test(raw)) return t("Deny");
  return t(raw);
}

export function renderPermissionRequestCard(
  container: HTMLElement,
  req: PermissionRequest,
  t: (s: string) => string,
  onResolved: () => void,
  onScrollRequest: () => void
): PermissionCardHandle {
  const card = container.createDiv({ cls: "va-permission-card" });

  const headerRow = card.createDiv({ cls: "va-permission-card-header" });
  const iconSpan = headerRow.createSpan({ cls: "va-permission-card-icon" });
  setIcon(iconSpan, "shield-alert");
  headerRow.createSpan({
    cls: "va-permission-card-title",
    text: t("Permission requested"),
  });

  const action = formatToolAction(req.toolName, req.title, t);
  headerRow.createSpan({
    cls: "va-permission-tool-badge",
    text: action.label,
  });

  if (req.command) {
    card.createEl("pre", {
      cls: "va-permission-code",
      text: redact(req.command),
    });
  } else if (req.filePath) {
    card.createEl("pre", {
      cls: "va-permission-code",
      text: redact(req.filePath),
    });
  } else if (action.target) {
    card.createDiv({
      cls: "va-permission-summary",
      text: redact(action.target),
    });
  }

  if (req.rawInput && typeof req.rawInput === "object") {
    const keys = Object.keys(req.rawInput as Record<string, unknown>);
    const hasExtra =
      keys.length > 1 || (!req.command && !req.filePath && keys.length > 0);
    if (hasExtra) {
      const det = card.createEl("details", { cls: "opencode-step-details" });
      det.createEl("summary").setText(t("Details"));
      let serialized = "";
      try {
        serialized = JSON.stringify(req.rawInput, null, 2);
      } catch {
        serialized = String(req.rawInput);
      }
      if (serialized.length > 3000) {
        serialized = serialized.slice(0, 3000) + "…";
      }
      det.createEl("pre", {
        cls: "opencode-step-io",
        text: redact(serialized),
      });
    }
  }

  const actionsRow = card.createDiv({ cls: "va-permission-actions" });
  const buttons: HTMLButtonElement[] = [];
  let resolved = false;

  const finalizeCard = (
    statusText: string,
    outcomeCls: "is-allowed" | "is-denied" | "is-cancelled"
  ) => {
    if (resolved) return;
    resolved = true;
    card.addClass("is-resolved");
    card.addClass(outcomeCls);
    for (const b of buttons) b.disabled = true;
    actionsRow.remove();
    const statusEl = card.createDiv({ cls: "va-permission-status" });
    const stIcon = statusEl.createSpan({ cls: "va-permission-status-icon" });
    setIcon(
      stIcon,
      outcomeCls === "is-allowed" ? "check" : outcomeCls === "is-denied" ? "x" : "slash"
    );
    statusEl.createSpan({ text: statusText });
  };

  for (const opt of req.options) {
    const allow = isAllowOption(opt);
    const deny = isRejectOption(opt);
    const label = localizeOptionLabel(opt, t);
    const btn = actionsRow.createEl("button", {
      cls:
        "va-permission-btn" +
        (allow ? " is-allow" : deny ? " is-deny" : ""),
      attr: { type: "button", "aria-label": label },
      text: label,
    });
    btn.addEventListener("click", () => {
      if (resolved) return;
      const statusLabel = allow
        ? t("Allowed")
        : deny
          ? t("Denied")
          : label;
      finalizeCard(statusLabel, allow ? "is-allowed" : "is-denied");
      onResolved();
      req.respond(opt.optionId);
    });
    buttons.push(btn);
  }

  onScrollRequest();

  return {
    cancel: () => {
      if (resolved) return;
      finalizeCard(t("Cancelled"), "is-cancelled");
      onResolved();
      req.respond(null);
    },
  };
}
