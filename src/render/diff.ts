/**
 * Opt-in shaded red/green diff theme ("shaded" diffStyle) for Pi `edit` cards,
 * `bash`/`powershell` unified diffs, and Markdown ````diff```` code blocks.
 *
 * Keeps Pi's built-in theme untouched when `state.diffStyle === "pi"` and
 * restores the enclosing tool box background at the end of every line so shaded
 * diff pills never punch dark holes in `toolSuccessBg` / `toolPendingBg`.
 */
import type { ToolRendererResolver, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { state } from "../state.ts";
import type { ThemeLike } from "../style.ts";

export interface DiffPalette {
	removedOpen: string;
	removedAccentOpen: string;
	addedOpen: string;
	addedAccentOpen: string;
}

const DARK_DIFF_PALETTE: DiffPalette = {
	removedOpen: "\x1b[48;2;76;20;20m\x1b[38;2;252;165;165m",
	removedAccentOpen: "\x1b[48;2;127;29;29m\x1b[38;2;254;226;226m",
	addedOpen: "\x1b[48;2;20;70;32m\x1b[38;2;134;239;172m",
	addedAccentOpen: "\x1b[48;2;22;101;52m\x1b[38;2;220;252;231m",
};

const LIGHT_DIFF_PALETTE: DiffPalette = {
	removedOpen: "\x1b[48;2;255;235;233m\x1b[38;2;130;7;30m",
	removedAccentOpen: "\x1b[48;2;255;193;192m\x1b[38;2;102;0;20m",
	addedOpen: "\x1b[48;2;230;255;236m\x1b[38;2;17;99;41m",
	addedAccentOpen: "\x1b[48;2;171;242;188m\x1b[38;2;10;69;28m",
};

const FG_RESET = "\x1b[39m";
const BG_RESET = "\x1b[49m";

export function diffPaletteForAppearance(appearance: string | undefined): DiffPalette {
	return appearance === "light" ? LIGHT_DIFF_PALETTE : DARK_DIFF_PALETTE;
}

export function safeBgAnsi(theme: ThemeLike, bgToken: string): string {
	try {
		return theme.getBgAnsi(bgToken) ?? "";
	} catch {
		return "";
	}
}

function safeContextFg(theme: ThemeLike, text: string): string {
	if (!text) return "";
	try {
		return theme.fg("toolDiffContext", text);
	} catch {
		try {
			return theme.fg("muted", text);
		} catch {
			return text;
		}
	}
}

/** Style one diff line with red or green shaded background, restoring `restoreBgAnsi` afterwards. */
export function formatShadedDiffLine(
	kind: "added" | "removed",
	text: string,
	appearance?: "light" | "dark",
	restoreBgAnsi = "",
): string {
	if (!text) return "";
	const palette = diffPaletteForAppearance(appearance);
	const open = kind === "added" ? palette.addedOpen : palette.removedOpen;
	return `${open}${text}${FG_RESET}${restoreBgAnsi || BG_RESET}`;
}

function splitIntraLineChange(oldText: string, newText: string): {
	oldParts: [string, string, string];
	newParts: [string, string, string];
} {
	let prefix = 0;
	const minLen = Math.min(oldText.length, newText.length);
	while (prefix < minLen && oldText[prefix] === newText[prefix]) {
		prefix++;
	}
	// Snap prefix back to a non-alphanumeric boundary so identifiers aren't half-highlighted.
	while (prefix > 0 && /[A-Za-z0-9_]/.test(oldText[prefix - 1]!)) {
		prefix--;
	}
	let suffix = 0;
	while (
		suffix < minLen - prefix &&
		oldText[oldText.length - 1 - suffix] === newText[newText.length - 1 - suffix]
	) {
		suffix++;
	}
	while (
		suffix > 0 &&
		prefix + suffix < minLen &&
		/[A-Za-z0-9_]/.test(oldText[oldText.length - suffix]!)
	) {
		suffix--;
	}
	const oldMidEnd = oldText.length - suffix;
	const newMidEnd = newText.length - suffix;
	return {
		oldParts: [oldText.slice(0, prefix), oldText.slice(prefix, oldMidEnd), oldText.slice(oldMidEnd)],
		newParts: [newText.slice(0, prefix), newText.slice(prefix, newMidEnd), newText.slice(newMidEnd)],
	};
}

function formatShadedContentWithHighlight(
	parts: [string, string, string],
	baseOpen: string,
	accentOpen: string,
): string {
	const [head, changed, tail] = parts;
	if (!changed) return `${head}${tail}`;
	return `${head}${accentOpen}${changed}${baseOpen}${tail}`;
}

interface ParsedPiDiffLine {
	prefix: "+" | "-" | " ";
	lineNum: string;
	content: string;
}

function parsePiDiffLine(line: string): ParsedPiDiffLine | null {
	const match = /^([+-\s])(\s*\d*)\s(.*)$/.exec(line);
	if (!match) return null;
	return {
		prefix: match[1] as "+" | "-" | " ",
		lineNum: match[2]!,
		content: match[3]!.replace(/\t/g, "   "),
	};
}

/**
 * Render Pi's line-numbered `edit` diff (`+92 code`, `-92 code`, ` 90 code`)
 * using the shaded red/green theme while keeping `toolSuccessBg`/`toolPendingBg` seamless.
 */
export function renderShadedPiDiff(
	diffText: string,
	theme: ThemeLike,
	bgToken = "toolSuccessBg",
): string {
	const palette = diffPaletteForAppearance(theme.appearance);
	const restoreBg = safeBgAnsi(theme, bgToken) || BG_RESET;
	const lines = diffText.split("\n");
	const out: string[] = [];

	let i = 0;
	while (i < lines.length) {
		const raw = lines[i]!;
		const parsed = parsePiDiffLine(raw);
		if (!parsed) {
			out.push(safeContextFg(theme, raw));
			i++;
			continue;
		}
		if (parsed.prefix === "-") {
			const removed: ParsedPiDiffLine[] = [];
			while (i < lines.length) {
				const p = parsePiDiffLine(lines[i]!);
				if (!p || p.prefix !== "-") break;
				removed.push(p);
				i++;
			}
			const added: ParsedPiDiffLine[] = [];
			while (i < lines.length) {
				const p = parsePiDiffLine(lines[i]!);
				if (!p || p.prefix !== "+") break;
				added.push(p);
				i++;
			}
			if (removed.length === 1 && added.length === 1) {
				const r = removed[0]!;
				const a = added[0]!;
				const { oldParts, newParts } = splitIntraLineChange(r.content, a.content);
				const rBody = formatShadedContentWithHighlight(oldParts, palette.removedOpen, palette.removedAccentOpen);
				const aBody = formatShadedContentWithHighlight(newParts, palette.addedOpen, palette.addedAccentOpen);
				out.push(`${palette.removedOpen}${r.lineNum} - ${rBody}${FG_RESET}${restoreBg}`);
				out.push(`${palette.addedOpen}${a.lineNum} + ${aBody}${FG_RESET}${restoreBg}`);
			} else {
				for (const r of removed) {
					out.push(`${palette.removedOpen}${r.lineNum} - ${r.content}${FG_RESET}${restoreBg}`);
				}
				for (const a of added) {
					out.push(`${palette.addedOpen}${a.lineNum} + ${a.content}${FG_RESET}${restoreBg}`);
				}
			}
			continue;
		}
		if (parsed.prefix === "+") {
			out.push(`${palette.addedOpen}${parsed.lineNum} + ${parsed.content}${FG_RESET}${restoreBg}`);
			i++;
			continue;
		}
		out.push(safeContextFg(theme, `${parsed.lineNum}   ${parsed.content}`));
		i++;
	}

	return out.join("\n");
}

interface TextLike {
	setText(text: string): void;
}

function isTextLike(value: unknown): value is TextLike {
	return Boolean(value && typeof value === "object" && typeof (value as TextLike).setText === "function");
}

function unwrapContainer(comp: unknown): { children?: unknown[]; preview?: unknown; settledError?: boolean; invalidate?: () => void } | undefined {
	if (!comp || typeof comp !== "object") return undefined;
	const rec = comp as { inner?: unknown; children?: unknown[]; preview?: unknown; settledError?: boolean; invalidate?: () => void };
	if (rec.inner && typeof rec.inner === "object") {
		return rec.inner as { children?: unknown[]; preview?: unknown; settledError?: boolean; invalidate?: () => void };
	}
	return rec;
}

function patchEditBoxDiff(
	comp: unknown,
	theme: ThemeLike,
	fallbackBgToken: string,
): void {
	const box = unwrapContainer(comp);
	const preview = box?.preview as { diff?: unknown; error?: unknown } | undefined;
	if (!box || !preview || typeof preview.diff !== "string") return;
	const children = box.children;
	if (!Array.isArray(children) || children.length < 2) return;
	const last = children[children.length - 1];
	if (!isTextLike(last)) return;
	const bgToken = box.settledError ? "toolErrorBg" : "toolSuccessBg";
	last.setText(renderShadedPiDiff(preview.diff, theme, bgToken || fallbackBgToken));
	box.invalidate?.();
}

/**
 * Create a Pi `ToolRendererResolver` applying `state.diffStyle === "shaded"`
 * to `edit` / `pi__edit` tool previews and results while leaving `"pi"` mode
 * completely unchanged.
 */
export function createDiffToolRendererResolver(): ToolRendererResolver {
	return (toolName: string, next: () => ToolRenderers | undefined): ToolRenderers | undefined => {
		const base = next();
		if (toolName !== "edit" && toolName !== "pi__edit") {
			return base;
		}
		if (!base) return base;

		return {
			renderShell: base.renderShell,
			renderCall: base.renderCall
				? (args, theme, context) => {
						const comp = base.renderCall!(args, theme, context);
						if (!state.enabled || state.diffStyle !== "shaded") return comp;
						try {
							patchEditBoxDiff(comp, theme as ThemeLike, "toolPendingBg");
						} catch {
							// Never break Pi's built-in edit call rendering.
						}
						return comp;
					}
				: undefined,
			renderResult: base.renderResult
				? (result, options, theme, context) => {
						const comp = base.renderResult!(result, options, theme, context);
						if (!state.enabled || state.diffStyle !== "shaded") return comp;
						try {
							const typedTheme = theme as ThemeLike;
							const bgToken = options?.isPartial
								? "toolPendingBg"
								: context?.isError || result?.isError
									? "toolErrorBg"
									: "toolSuccessBg";
							const callComp = (context?.state as { callComponent?: unknown } | undefined)?.callComponent;
							if (callComp) {
								patchEditBoxDiff(callComp, typedTheme, bgToken);
							}
							const rawDiff = (result as { details?: { diff?: unknown } } | undefined)?.details?.diff;
							if (typeof rawDiff === "string" && comp && typeof comp === "object") {
								const children = (comp as { children?: unknown[] }).children;
								if (Array.isArray(children) && children.length > 0) {
									const last = children[children.length - 1];
									if (isTextLike(last)) {
										last.setText(renderShadedPiDiff(rawDiff, typedTheme, bgToken));
										(comp as { invalidate?: () => void }).invalidate?.();
									}
								}
							}
						} catch {
							// Never break Pi's built-in edit result rendering.
						}
						return comp;
					}
				: undefined,
		};
	};
}
