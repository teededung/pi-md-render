/** Runtime switches shared by the patch, the renderers and the /better-render command. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type MathMode = "streaming" | "final" | "off";
export type DiffStyle = "pi" | "shaded";

export function normalizeDiffStyle(raw: unknown): DiffStyle | undefined {
	if (typeof raw !== "string") return undefined;
	const v = raw.trim().toLowerCase();
	if (v === "pi" || v === "default") return "pi";
	if (v === "shaded" || v === "tinted" || v === "highlight") return "shaded";
	return undefined;
}

export function defaultSettingsPath(): string {
	return join(homedir(), ".pi", "agent", "settings.json");
}

export function loadDiffStyle(settingsPath = defaultSettingsPath()): DiffStyle {
	const fromEnv = normalizeDiffStyle(process.env.PI_BETTER_RENDER_DIFF_STYLE);
	if (fromEnv) return fromEnv;
	try {
		if (!existsSync(settingsPath)) return "pi";
		const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as { betterRender?: { diffStyle?: unknown } } | null;
		return normalizeDiffStyle(parsed?.betterRender?.diffStyle) ?? "pi";
	} catch {
		return "pi";
	}
}

export function saveDiffStyle(diffStyle: DiffStyle, settingsPath = defaultSettingsPath()): boolean {
	let root: Record<string, unknown> = {};
	try {
		if (existsSync(settingsPath)) {
			const raw = readFileSync(settingsPath, "utf8").trim();
			if (raw) {
				const parsed = JSON.parse(raw);
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
				root = parsed as Record<string, unknown>;
			}
		}
	} catch {
		// Preserve malformed user settings instead of overwriting them.
		return false;
	}
	const existing =
		root.betterRender && typeof root.betterRender === "object" && !Array.isArray(root.betterRender)
			? (root.betterRender as Record<string, unknown>)
			: {};
	root.betterRender = { ...existing, diffStyle };
	mkdirSync(dirname(settingsPath), { recursive: true });
	writeFileSync(settingsPath, `${JSON.stringify(root, null, 2)}\n`, "utf8");
	return true;
}

export const state = {
	/** Rich Markdown rendering replaces pi's built-in assistant Markdown. */
	enabled: true,
	/** When formulas become images: while streaming, only after message_end, or never. */
	math: "streaming" as MathMode,
	/** Draw ```mermaid blocks as diagrams instead of showing their source. */
	mermaid: true,
	/** Colorize bash/powershell tool commands and stdout/stderr (diffs, git status/stat, tests, JSON). */
	shell: true,
	/** Diff color style: "pi" keeps Pi's built-in foreground diff colors; "shaded" applies red/green background highlights. */
	diffStyle: loadDiffStyle(),
	/** Show line numbers in code blocks. */
	lineNumbers: false,
	/** Append context-sanitizer diagnostics to ~/.pi/agent/better-render-debug.log. */
	debug: process.env.PI_BETTER_RENDER_DEBUG === "1",
	/** Bumped whenever something that affects rendered output changes (mode, theme, math engine loaded). */
	version: 0,
};

export function bumpVersion(): void {
	state.version++;
}

let renderRequester: (() => void) | undefined;

export function setRenderRequester(fn: (() => void) | undefined): () => void {
	renderRequester = fn;
	return () => {
		if (fn && renderRequester === fn) renderRequester = undefined;
	};
}

/** Ask the TUI for a new frame (used after asynchronous work finishes). */
export function requestRender(): void {
	renderRequester?.();
}
