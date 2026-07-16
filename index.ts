import {
  DynamicBorder,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  type EditorComponent,
  matchesKey,
  type SelectItem,
  SelectList,
  Text,
} from "@earendil-works/pi-tui";

interface JumpItem {
  id: string;
  role: "user" | "assistant";
  text: string;
}

function messageText(entry: SessionEntry): string {
  if (entry.type !== "message" || !("content" in entry.message)) return "";
  const content = entry.message.content;
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";

  return content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

function hasToolCall(entry: SessionEntry): boolean {
  if (entry.type !== "message" || entry.message.role !== "assistant") return false;
  const content = entry.message.content;
  return Array.isArray(content) && content.some((part) => part.type === "toolCall");
}

function jumpItems(entries: SessionEntry[]): JumpItem[] {
  const items: JumpItem[] = [];

  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const role = entry.message.role;
    if (role !== "user" && role !== "assistant") continue;
    if (role === "assistant" && hasToolCall(entry)) continue;

    const text = messageText(entry);
    if (!text) continue;
    items.push({ id: entry.id, role, text });
  }

  return items;
}

function oneLine(text: string, maxLength?: number): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (maxLength === undefined || compact.length <= maxLength) return compact;
  return `${compact.slice(0, maxLength - 1)}…`;
}

function normalizeAnchor(text: string): string {
  return text
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/^\s*(?:#{1,6}|>|[-+*]|\d+[.)])\s+/g, "")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function anchorCandidates(text: string): string[] {
  const candidates = text
    .split("\n")
    .map(normalizeAnchor)
    .filter((line) => line.length >= 8)
    .sort((left, right) => right.length - left.length)
    .map((line) => line.slice(0, 160));

  const summary = normalizeAnchor(oneLine(text, 160));
  if (summary.length >= 8) candidates.push(summary);
  return [...new Set(candidates)];
}

function locateItemRows(scrollback: string, items: JumpItem[]): Map<string, number> {
  const lines = scrollback.split("\n");
  const normalizedLines = lines.map(normalizeAnchor);
  const locations = new Map<string, number>();
  let before = lines.length - 1;

  for (let itemIndex = items.length - 1; itemIndex >= 0; itemIndex--) {
    const item = items[itemIndex];
    if (!item) continue;
    const candidates = anchorCandidates(item.text);
    let found = -1;

    for (let lineIndex = before; lineIndex >= 0 && found < 0; lineIndex--) {
      const line = normalizedLines[lineIndex] ?? "";
      if (line.length < 8) continue;
      if (candidates.some((candidate) => line.includes(candidate) || candidate.includes(line))) {
        found = lineIndex;
      }
    }

    if (found >= 0) {
      locations.set(item.id, found);
      before = found - 1;
    }
  }

  return locations;
}

function searchNeedle(line: string): string {
  return line.replace(/\s+/g, " ").trim().slice(0, 240);
}

async function performCmuxAction(
  pi: ExtensionAPI,
  surfaceId: string,
  action: string,
): Promise<boolean> {
  const script = [
    "on run argv",
    "set surfaceId to item 1 of argv",
    "set ghosttyAction to item 2 of argv",
    "tell application \"cmux\"",
    "perform action ghosttyAction on terminal id surfaceId",
    "end tell",
    "end run",
  ].join("\n");
  const result = await pi.exec("osascript", ["-e", script, surfaceId, action], { timeout: 5_000 });
  return result.code === 0 && result.stdout.trim().toLowerCase() === "true";
}

async function jumpWithCmux(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  selected: JumpItem,
  items: JumpItem[],
): Promise<void> {
  const surfaceId = process.env.CMUX_SURFACE_ID;
  if (!surfaceId) {
    ctx.ui.notify("Cannot jump: this terminal is not running in cmux", "warning");
    return;
  }

  const screen = await pi.exec(
    "cmux",
    ["read-screen", "--surface", surfaceId, "--scrollback"],
    { timeout: 10_000 },
  );
  if (screen.code !== 0) {
    ctx.ui.notify(`cmux read-screen failed: ${screen.stderr.trim() || "unknown error"}`, "error");
    return;
  }

  const lines = screen.stdout.split("\n");
  const locations = locateItemRows(screen.stdout, items);
  const lineIndex = locations.get(selected.id);
  if (lineIndex === undefined) {
    ctx.ui.notify("Could not find that message in cmux scrollback", "warning");
    return;
  }

  const needle = searchNeedle(lines[lineIndex] ?? "");
  if (needle.length < 8) {
    ctx.ui.notify("Could not derive a searchable cmux scrollback anchor", "warning");
    return;
  }

  // Asking Ghostty to search for the exact rendered line is more reliable than
  // translating logical session lines into terminal rows. Ghostty owns line
  // wrapping and reflow, so it can move directly to the matching cell range.
  const searchStarted = await performCmuxAction(pi, surfaceId, `search:${needle}`);
  if (!searchStarted) {
    ctx.ui.notify("cmux could not search for the selected message", "error");
    return;
  }

  // `search:` sets Ghostty's search term but does not select or reveal a
  // result. Explicit navigation is what moves the terminal viewport.
  const jumped = await performCmuxAction(pi, surfaceId, "navigate_search:previous");
  if (!jumped) {
    await performCmuxAction(pi, surfaceId, "end_search");
    ctx.ui.notify("cmux found no scrollback match for the selected message", "warning");
    return;
  }

  // Search is asynchronous inside Ghostty. Leave enough time for it to reveal
  // the result, then close the search UI without moving the viewport.
  await new Promise((resolve) => setTimeout(resolve, 250));
  await performCmuxAction(pi, surfaceId, "end_search");
}

async function openJumpNavigator(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
  if (ctx.mode !== "tui") return;

  const items = jumpItems(ctx.sessionManager.getBranch());
  if (items.length === 0) {
    ctx.ui.notify("No prompts or final responses in this session", "info");
    return;
  }

  const displayItems = [...items].reverse();

  const selected = await ctx.ui.custom<JumpItem | null>(
    (tui, theme, _keybindings, done) => {
      const container = new Container();
      container.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));
      container.addChild(new Text(theme.fg("accent", theme.bold("Jump transcript")), 1, 0));
      container.addChild(
        new Text(
          theme.fg("dim", "j/k or Up/Down moves. Enter jumps. Esc closes."),
          1,
          0,
        ),
      );

      const selectItems: SelectItem[] = displayItems.map((item, index) => ({
        value: String(index),
        label: `${item.role === "user" ? "You" : "Pi "}  ${oneLine(item.text)}`,
      }));
      const list = new SelectList(selectItems, Math.min(displayItems.length, Math.max(8, (process.stdout.rows || 24) - 6)), {
        selectedPrefix: (text) => theme.fg("accent", text),
        selectedText: (text) => theme.fg("accent", text),
        description: (text) => theme.fg("muted", text),
        scrollInfo: (text) => theme.fg("dim", text),
        noMatch: (text) => theme.fg("warning", text),
      });
      list.onSelect = (item) => done(displayItems[Number(item.value)] ?? null);
      list.onCancel = () => done(null);
      container.addChild(list);
      container.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));

      return {
        render: (width) => container.render(width),
        invalidate: () => container.invalidate(),
        handleInput: (data) => {
          const listInput = matchesKey(data, "k")
            ? "\x1b[A"
            : matchesKey(data, "j")
              ? "\x1b[B"
              : data;
          list.handleInput?.(listInput);
          tui.requestRender();
        },
      };
    },
    {
      overlay: true,
      overlayOptions: {
        width: "98%",
        maxHeight: "96%",
        anchor: "center",
        margin: 0,
      },
    },
  );

  if (!selected) return;

  // Let the overlay close and the underlying transcript finish repainting before
  // reading cmux scrollback and moving its viewport.
  await new Promise((resolve) => setTimeout(resolve, 80));
  await jumpWithCmux(pi, ctx, selected, items);
}

function wrapPiVimLeader(pi: ExtensionAPI, ctx: ExtensionContext): void {
  const previous = ctx.ui.getEditorComponent();
  if (!previous) return;

  ctx.ui.setEditorComponent((tui, theme, keybindings) => {
    const editor = previous(tui, theme, keybindings) as EditorComponent & {
      getMode?: () => string;
      handleInput?: (data: string) => void;
    };
    let leaderPending = false;

    return new Proxy(editor, {
      get(target, property) {
        if (property === "handleInput") {
          return (data: string) => {
            const mode = target.getMode?.();
            if (leaderPending) {
              leaderPending = false;
              if (mode === "normal" && data === "j") {
                // Let pi-vim consume the unknown leader key so it clears its own
                // pending leader state and which-key widget without taking an action.
                target.handleInput?.(data);
                void openJumpNavigator(pi, ctx).catch((error) => {
                  ctx.ui.notify(`Could not open jump navigator: ${String(error)}`, "error");
                });
                return;
              }
            }

            if (mode === "normal" && data === " ") leaderPending = true;
            target.handleInput?.(data);
          };
        }

        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
      set(target, property, value) {
        return Reflect.set(target, property, value, target);
      },
    });
  });
}

export default function piJump(pi: ExtensionAPI): void {
  let wrapTimer: ReturnType<typeof setTimeout> | undefined;

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;

    // session_start handlers run in extension load order. pi-vim may run after
    // this extension, so defer until every extension has installed its editor.
    // Wrapping synchronously can observe Pi's default editor instead of pi-vim.
    clearTimeout(wrapTimer);
    wrapTimer = setTimeout(() => {
      wrapTimer = undefined;
      wrapPiVimLeader(pi, ctx);
    }, 0);
  });

  pi.on("session_shutdown", () => {
    clearTimeout(wrapTimer);
    wrapTimer = undefined;
  });

  pi.registerCommand("jump", {
    description: "Browse prompts and final responses, then jump through cmux scrollback",
    handler: async (_args, ctx) => openJumpNavigator(pi, ctx),
  });
}
