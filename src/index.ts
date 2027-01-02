/**
 * pi-better-render — streaming-first rich Markdown, code and math for pi's TUI.
 *
 * Display-only by construction: assistant messages are rendered by swapping
 * pi's Markdown component (see patch.ts); message content, the session file
 * and the LLM context always keep the original Markdown/LaTeX. A `context`
 * hook additionally strips any terminal image artifacts before each request.
 */
import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, copyToClipboard, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { textFontStatus } from "./math/cjk-font.ts";
import { forgetFormulaSources, installCopyHook, type SelectionHost } from "./math/copy.ts";
import { createMathRenderer, mathStats, clearFormulaCache, consumeDeferredMathFormulas } from "./math/formula.ts";
import { type AltScreenTarget, deleteImages, forgetImages, imageMode, installFrameHook, installOrcaAltScreenPatch } from "./math/kitty.ts";
import { loadMathJax, mathjaxBundled, mathjaxError, mathjaxReady, texPackagesStatus } from "./math/mathjax.ts";
import { detectTexBackend } from "./math/tex-backend.ts";
import { applyPatch, type PatchHandle } from "./patch.ts";
import { clearLexCache } from "./render/lexer.ts";
import { depsDir, mermaidEngine } from "./render/mermaid.ts";
import { cacheStats, clearBlockCache, RichMarkdown } from "./render/rich-markdown.ts";
import { createCodemodeToolRendererResolver } from "./render/codemode.ts";
import { createDiffToolRendererResolver } from "./render/diff.ts";
import { createShellToolRendererResolver } from "./render/shell.ts";
import { containsRenderArtifacts, sanitizeMessages } from "./sanitize.ts";
import { bumpVersion, type MathMode, normalizeDiffStyle, saveDiffStyle, setRenderRequester, state } from "./state.ts";
import { createStyle, plainStyle, type Style, styleKey } from "./style.ts";

/**
 * Forget everything rendered: the next frames re-rasterize and re-send what is
 * visible. Terminal images are freed only on an explicit clear-cache; at
 * session end they stay, so the formulas left in the scrollback keep showing.
 */
function dropCaches(freeTerminalImages: boolean): void {
	clearBlockCache();
	clearLexCache();
	clearFormulaCache();
	forgetFormulaSources();
	if (freeTerminalImages) deleteImages();
	else forgetImages();
}

function debugLog(line: string): void {
	if (!state.debug) return;
	try {
		appendFileSync(join(homedir(), ".pi", "agent", "better-render-debug.log"), `[${new Date().toISOString()}] ${line}\n`);
	} catch {
		// ignore
	}
}

function statusText(patchError?: string): string {
	const tex = detectTexBackend();
	const lookups = cacheStats.hits + cacheStats.misses;
	const avg = mathStats.rendered > 0 ? (mathStats.totalMs / mathStats.rendered).toFixed(1) : "–";
	const richStatus = patchError ? `incompatible (${patchError})` : state.enabled ? "on" : "off";
	return [
		`rich markdown: ${richStatus}   math: ${state.math}   line numbers: ${state.lineNumbers ? "on" : "off"}   mermaid: ${state.mermaid ? "on" : "off"}   shell: ${state.shell ? "on" : "off"}   diff: ${state.diffStyle}`,
		`math engine: ${mathjaxReady() ? `MathJax${mathjaxBundled() ? " (bundled)" : ""} + resvg` : mathjaxError() ? `unavailable (${mathjaxError()})` : "loading…"}`,
		`TeX packages: ${texPackagesStatus()}`,
		`TeX fallback: ${tex ? tex.name : "none"}   images: ${imageStatus()}`,
		`text fonts: ${textFontStatus()}`,
		`mermaid renderer: ${mermaidStatus()}`,
		`formulas: ${mathStats.rendered} rendered (avg ${avg} ms), ${mathStats.texRendered} via TeX, ${mathStats.failed} failed`,
		`block cache: ${lookups ? Math.round((cacheStats.hits / lookups) * 100) : 0}% hits of ${lookups}`,
	].join("\n");
}

function imageStatus(): string {
	const mode = imageMode();
	if (mode === "placeholder") return "kitty placeholders";
	if (mode === "direct") return "kitty direct placements";
	return "unavailable (Unicode fallback)";
}

function mermaidStatus(): string {
	const { state: engine, error } = mermaidEngine();
	if (engine === "idle") return "not loaded (downloads on the first diagram)";
	if (engine === "installing") return `downloading to ${depsDir()}…`;
	if (engine === "unavailable") return `unavailable (${error})`;
	return engine;
}

const COMMANDS = [
	{ value: "status", label: "status", description: "Show renderer status" },
	{ value: "on", label: "on", description: "Use rich rendering for assistant messages" },
	{ value: "off", label: "off", description: "Restore pi's built-in Markdown rendering" },
	{ value: "math:streaming", label: "math:streaming", description: "Render formulas as images while streaming" },
	{ value: "math:final", label: "math:final", description: "Render formulas as images after the message ends" },
	{ value: "math:off", label: "math:off", description: "Never render formulas as images" },
	{ value: "lines", label: "lines", description: "Toggle code block line numbers" },
	{ value: "mermaid", label: "mermaid", description: "Toggle drawing mermaid blocks as diagrams" },
	{ value: "shell", label: "shell", description: "Toggle rich color rendering for bash/powershell/codemode tool cards" },
	{ value: "diff:pi", label: "diff:pi", description: "Use Pi's built-in foreground diff colors" },
	{ value: "diff:shaded", label: "diff:shaded", description: "Use red/green shaded diff backgrounds without altering Pi's theme" },
	{ value: "clear-cache", label: "clear-cache", description: "Drop cached renders and terminal images" },
];

export default function piBetterRender(pi: ExtensionAPI): void {
	let ui: ExtensionContext["ui"] | undefined;
	let tui: { mode?: string; requestRender?: () => void; invalidate?: () => void; terminal?: { write(data: string): void } } | undefined;
	let uninstallFrameHook: (() => void) | undefined;
	let uninstallCopyHook: (() => void) | undefined;
	let uninstallOrcaAltScreenPatch: (() => void) | undefined;
	let releasePatch: (() => void) | undefined;
	let releaseRequester: (() => void) | undefined;
	let patchError: string | undefined;
	let styleCache: { colors: unknown; diffStyle: typeof state.diffStyle; key: string; style: Style } | undefined;
	const math = createMathRenderer(() => currentStyle().mathColor);

	function currentHighlighter(): Style["highlight"] {
		try {
			const md = getMarkdownTheme();
			if (md.highlightCode) return (code, lang) => md.highlightCode!(code, lang);
		} catch {
			// no highlighting available
		}
		return () => undefined;
	}

	pi.registerToolRenderer?.(createShellToolRendererResolver(currentHighlighter));
	const codemode = createCodemodeToolRendererResolver(currentHighlighter);
	pi.registerToolRenderer?.(codemode);
	pi.registerToolRenderer?.(createDiffToolRendererResolver());

	/**
	 * The Style for pi's current theme. Components ask for it on every render, so
	 * a theme switch (including pi's `system` theme following the terminal from
	 * light to dark) also recolors messages already on screen.
	 */
	function currentStyle(): Style {
		const theme = ui?.theme;
		if (!theme) return plainStyle();
		// pi 0.99+ hands out a new `colors` object whenever the theme or the terminal's colors change.
		let colors: unknown;
		try {
			colors = theme.colors;
		} catch {
			colors = undefined;
		}
		if (styleCache && styleCache.diffStyle === state.diffStyle && colors !== undefined && colors === styleCache.colors) {
			return styleCache.style;
		}
		const key = styleKey(theme);
		if (styleCache?.key === key) {
			styleCache.colors = colors;
			styleCache.diffStyle = state.diffStyle;
			return styleCache.style;
		}
		const style = createStyle(theme, currentHighlighter(), key);
		styleCache = { colors, diffStyle: state.diffStyle, key, style };
		return style;
	}

	/** Re-render every message (after a mode switch, theme change or clear-cache). */
	function refreshAll(): void {
		styleCache = undefined;
		bumpVersion();
		try {
			tui?.invalidate?.();
			tui?.requestRender?.();
		} catch {
			// TUI gone (shutdown)
		}
	}

	/** Request a frame without invalidating non-Markdown tool cards (used when math.key changes). */
	function refreshMarkdownOnly(): void {
		try {
			tui?.requestRender?.();
		} catch {
			// TUI gone (shutdown)
		}
	}

	let activePatch: PatchHandle | undefined;
	function installMarkdownPatch(): PatchHandle {
		releasePatch?.();
		const handle: PatchHandle = applyPatch((text, paddingX, streaming, transform) => {
			return new RichMarkdown(text, {
				style: currentStyle,
				math,
				streaming,
				paddingX,
				transform,
				getCopyCode: () => (tui?.mode === "fullscreen" ? copyToClipboard : undefined),
				onCopyError: (error) => ui?.notify(`Could not copy code: ${error instanceof Error ? error.message : String(error)}`, "error"),
				requestRender: () => tui?.requestRender?.(),
			});
		});
		activePatch = handle;
		releasePatch = handle.release;
		patchError = handle.reason;
		return handle;
	}

	// Install before Pi's `beforeSessionStart` (`rebuildChatFromMessages` on /reload)
	// so rebuilt assistant messages are created directly with RichMarkdown instead of
	// requiring a full `tui.invalidate()` pass across thousands of tool cards.
	installMarkdownPatch();

	/** Grab pi's TUI instance through a widget factory, then remove the widget again. */
	function captureTui(ctx: ExtensionContext): void {
		const key = "pi-better-render:probe";
		try {
			ctx.ui.setWidget(key, (instance) => {
				tui = instance;
				return { render: () => [], invalidate() {} };
			});
			ctx.ui.setWidget(key, undefined);
		} catch {
			tui = undefined;
		}
		releaseRequester?.();
		releaseRequester = setRenderRequester(() => tui?.requestRender?.());
		// Send formula images along with the frames that display them (and again after a full clear).
		uninstallFrameHook?.();
		uninstallFrameHook = tui?.terminal && typeof tui.terminal.write === "function" ? installFrameHook(tui.terminal) : undefined;
		// Fullscreen selections copy formulas as their Markdown instead of placeholder characters.
		uninstallCopyHook?.();
		uninstallCopyHook = installCopyHook(tui as SelectionHost | undefined);
		uninstallOrcaAltScreenPatch?.();
		const uninstallDefaultAltScreen = installOrcaAltScreenPatch();
		const liveProto = tui?.mode === "fullscreen" ? (Object.getPrototypeOf(tui) as AltScreenTarget | null) : null;
		const uninstallLiveAltScreen = liveProto && liveProto !== Object.prototype ? installOrcaAltScreenPatch(liveProto) : undefined;
		uninstallOrcaAltScreenPatch = () => {
			uninstallLiveAltScreen?.();
			uninstallDefaultAltScreen();
		};
	}

	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI) {
			releasePatch?.();
			releasePatch = undefined;
			activePatch = undefined;
			return;
		}
		ui = ctx.ui;
		styleCache = undefined;
		captureTui(ctx);
		const alreadyPatched = Boolean(releasePatch && activePatch?.installed && activePatch.isActive());
		const handle = alreadyPatched ? activePatch! : installMarkdownPatch();
		if (!handle.installed && handle.reason) {
			ctx.ui.notify(`pi-better-render disabled: ${handle.reason}`, "warning");
		}
		if (!alreadyPatched) {
			refreshAll();
		} else {
			refreshMarkdownOnly();
		}
		if (!mathjaxReady()) {
			void loadMathJax().then((ok) => {
				debugLog(ok ? "MathJax loaded" : `MathJax unavailable: ${mathjaxError()}`);
				// Only trigger a frame when at least one formula actually waited for MathJax.
				// RichMarkdown's version key includes math.key (mathjaxReady 0 -> 1), so
				// requestRender() re-renders Markdown without invalidating tool cards.
				if (ok && consumeDeferredMathFormulas()) refreshMarkdownOnly();
			});
		}
	});

	pi.on("session_shutdown", (event) => {
		codemode.clearRefreshes();
		const isReload = (event as { reason?: unknown } | undefined)?.reason === "reload";
		releasePatch?.();
		releasePatch = undefined;
		activePatch = undefined;
		uninstallFrameHook?.();
		uninstallFrameHook = undefined;
		uninstallCopyHook?.();
		uninstallCopyHook = undefined;
		uninstallOrcaAltScreenPatch?.();
		uninstallOrcaAltScreenPatch = undefined;
		if (!isReload) {
			dropCaches(false);
		}
		releaseRequester?.();
		releaseRequester = undefined;
		tui = undefined;
		ui = undefined;
		styleCache = undefined;
	});

	// Safety net: the model must only ever see the original Markdown/LaTeX.
	pi.on("context", (event) => {
		const messages = event?.messages;
		if (!Array.isArray(messages)) return undefined;
		const result = sanitizeMessages(messages);
		if (state.debug) {
			const dirty = messages.filter((m: any) => containsRenderArtifacts(JSON.stringify(m.content ?? ""))).length;
			debugLog(`context: ${messages.length} messages, ${dirty} with render artifacts, ${result?.cleaned ?? 0} cleaned`);
		}
		return result ? { messages: result.messages } : undefined;
	});

	pi.registerCommand("better-render", {
		description: "Rich Markdown / math / shell / diff rendering: status | on | off | math:streaming|final|off | lines | mermaid | shell | diff:pi|shaded | clear-cache",
		getArgumentCompletions: (prefix) => COMMANDS.filter((c) => c.value.startsWith(prefix.trim())),
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			if (arg === "" || arg === "status") {
				ctx.ui.notify(statusText(patchError), "info");
				return;
			}
			if (arg === "on" || arg === "off") {
				state.enabled = arg === "on";
			} else if (arg.startsWith("math:")) {
				const mode = arg.slice(5) as MathMode;
				if (!["streaming", "final", "off"].includes(mode)) {
					ctx.ui.notify(`Unknown math mode "${mode}"`, "error");
					return;
				}
				state.math = mode;
			} else if (arg.startsWith("diff:")) {
				const diffStyle = normalizeDiffStyle(arg.slice(5));
				if (!diffStyle) {
					ctx.ui.notify(`Unknown diff style "${arg.slice(5)}". Try: diff:pi, diff:shaded`, "error");
					return;
				}
				state.diffStyle = diffStyle;
				saveDiffStyle(diffStyle);
			} else if (arg === "lines") {
				state.lineNumbers = !state.lineNumbers;
			} else if (arg === "mermaid") {
				state.mermaid = !state.mermaid;
			} else if (arg === "shell") {
				state.shell = !state.shell;
			} else if (arg === "clear-cache") {
				dropCaches(true);
			} else {
				ctx.ui.notify(`Unknown argument "${arg}". Try: ${COMMANDS.map((c) => c.value).join(", ")}`, "error");
				return;
			}
			refreshAll();
			ctx.ui.notify(statusText(patchError), "info");
		},
	});
}
