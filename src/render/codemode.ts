/**
 * Single-tool-call style rendering for Pi's `codemode` cards.
 *
 * Hides raw JavaScript glue source and raw script return values (`tuiText` /
 * JSON return blobs), while keeping a `codemode` container frame and rendering
 * each nested `tools.*` call inside it like an individual Pi tool call (with
 * full per-call `toolSummary` support, syntax-highlighted `$ <command>`,
 * clickable shortened file paths with `:line-end` ranges, and status/timing).
 */
import { homedir } from "node:os";
import { isAbsolute, relative as relativePath, resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import type { ToolRendererResolver } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	getCapabilities,
	hyperlink,
	Spacer,
	Text,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { state } from "../state.ts";
import type { Highlighter, ThemeLike } from "../style.ts";
import {
	colorizeShellOutput,
	extractToolSummaryArg,
	fg,
	formatInlineToolSummary,
	formatShellCommandCall,
	hasOuterToolSummary,
	isSettableText,
	sanitizeLineSgrForBox,
	sanitizeShellTextKeepSgr,
} from "./shell.ts";

export interface CodemodeCallRecord {
	name: string;
	args: string;
	status: "running" | "ok" | "error" | "cancelled";
	durationMs?: number;
	cost?: number;
	error?: string;
}

export interface ExtractedCodeCall {
	tool: string;
	args: Record<string, unknown>;
}

interface WritingProgress {
	code: string;
	updatedAt: number;
	timer?: NodeJS.Timeout;
}

interface CodemodeRenderState {
	writing?: WritingProgress;
	code?: string;
	extractedCalls?: ExtractedCodeCall[];
	runtimeCallCount?: number;
	runtimeDoneCount?: number;
	runtimeErrorCount?: number;
	runtimeRunningCount?: number;
}

export interface CodemodeHeaderProgress {
	done?: number;
	running?: number;
	errors?: number;
	isPartial?: boolean;
}

const CODEMODE_STATE = Symbol("piBetterRenderCodemode");
const SCRIPT_HEADER_RE = /^Script (completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/;
const OPTIONS_LINE_RE = /^\s*\/\/\s*@options:\s*(\{.*\})\s*$/;
const SGR_STRIP_RE = /\x1b\[[0-9;]*m/g;
const TAG_STRIP_RE = /<\/?[A-Za-z][^>]*>/g;
const TIMER_TEXT_RE = /^(?:Took|Elapsed)\s+\d/;
const SUMMARY_META_KEYS = new Set([
	"toolSummary",
	"toolAction",
	"tool_summary",
	"tool_action",
	"waitForPreviousTools",
]);
const CALL_PREVIEW_COUNT = 6;
const COLLAPSED_BASH_MAX_LINES = 3;
const COLLAPSED_BASH_LINE_CHARS = 140;
const COLLAPSED_OUTPUT_MAX_LINES = 4;
const EXPANDED_OUTPUT_MAX_LINES = 120;

function getTargetContainer(
	comp: unknown,
): { children: unknown[]; clear?: () => void; addChild?: (child: unknown) => void } | undefined {
	if (!comp || typeof comp !== "object") return undefined;
	const inner = (comp as { inner?: unknown }).inner;
	if (inner && typeof inner === "object" && Array.isArray((inner as { children?: unknown[] }).children)) {
		return inner as { children: unknown[]; clear?: () => void; addChild?: (child: unknown) => void };
	}
	if (Array.isArray((comp as { children?: unknown[] }).children)) {
		return comp as { children: unknown[]; clear?: () => void; addChild?: (child: unknown) => void };
	}
	return undefined;
}

function getCodemodeState(context: unknown): CodemodeRenderState | undefined {
	if (!context || typeof context !== "object") return undefined;
	const rawState = (context as { state?: unknown }).state;
	if (!rawState || typeof rawState !== "object") return undefined;
	const bag = rawState as Record<symbol, CodemodeRenderState | undefined>;
	bag[CODEMODE_STATE] ??= {};
	return bag[CODEMODE_STATE];
}

function writingHeader(
	writing: WritingProgress,
	theme: ThemeLike,
	invalidate: () => void,
	pendingRefreshes: Set<NodeJS.Timeout>,
): Component {
	const chars = Array.from(writing.code).length;
	const lines = writing.code ? 1 + (writing.code.match(/\n/g)?.length ?? 0) : 0;
	const title = formatCodemodeHeader("", theme) + fg(theme, "accent", "muted", " · Writing");
	const counts = ` · ${chars.toLocaleString("en-US")} char${chars === 1 ? "" : "s"} · ${lines} line${lines === 1 ? "" : "s"}`;
	return {
		invalidate() {},
		render(width) {
			const elapsed = Date.now() - writing.updatedAt;
			const idle = Math.floor(elapsed / 1000);
			// Only rearm on render, so a detached row cannot keep refreshing itself.
			if (!writing.timer) {
				const delay = idle < 10 ? 10_000 - elapsed : 1000 - (elapsed % 1000);
				const timer = setTimeout(() => {
					pendingRefreshes.delete(timer);
					writing.timer = undefined;
					invalidate();
				}, delay);
				timer.unref();
				pendingRefreshes.add(timer);
				writing.timer = timer;
			}
			const warning = idle >= 10 ? fg(theme, "warning", "syntaxNumber", ` · ${idle}s idle`) : "";
			const details = visibleWidth(title + counts + warning) <= width ? counts : ` · ${chars}c`;
			return [truncateToWidth(title + fg(theme, "muted", "dim", details) + warning, width)];
		},
	};
}

function formatDurationMs(ms: number | undefined): string {
	if (ms === undefined || !Number.isFinite(ms)) return "";
	return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function formatTokenBudget(tokens: number): string {
	if (tokens >= 1000 && tokens % 1000 === 0) return `${tokens / 1000}k tok`;
	if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k tok`;
	return `${tokens} tok`;
}

function formatCost(cost: number): string {
	return `$${cost >= 0.01 ? cost.toFixed(2) : cost.toPrecision(2)}`;
}

function expandHome(rawPath: string): string {
	const home = homedir();
	if (!home) return rawPath;
	if (rawPath === "~") return home;
	if (rawPath.startsWith("~/")) return `${home}${rawPath.slice(1)}`;
	return rawPath;
}

function shortenHome(rawPath: string): string {
	const home = homedir();
	if (!home) return rawPath;
	if (rawPath === home) return "~";
	if (rawPath.startsWith(`${home}/`)) return `~${rawPath.slice(home.length)}`;
	return rawPath;
}

/**
 * Middle-truncate a display path to fit within `maxWidth` terminal columns while
 * preserving the leading anchor (`~` or top-level folder) and as many trailing
 * parent directories + filename as fit.
 */
export function middleTruncatePath(displayPath: string, maxWidth: number): string {
	if (maxWidth <= 0 || visibleWidth(displayPath) <= maxWidth) return displayPath;
	if (maxWidth <= 2) return displayPath.slice(0, maxWidth);

	const parts = displayPath.split("/");
	if (parts.length >= 3) {
		const head = parts[0]!;
		const tailParts = [parts[parts.length - 1]!];
		const prefixWithEllipsis = `${head}/…/`;
		const prefixWidth = visibleWidth(prefixWithEllipsis);

		if (prefixWidth + visibleWidth(tailParts[0]!) <= maxWidth) {
			for (let i = parts.length - 2; i >= 1; i--) {
				const candidateTail = [parts[i]!, ...tailParts].join("/");
				if (prefixWidth + visibleWidth(candidateTail) <= maxWidth) {
					tailParts.unshift(parts[i]!);
				} else {
					break;
				}
			}
			return `${prefixWithEllipsis}${tailParts.join("/")}`;
		}

		const tailOnly = `…/${tailParts[0]!}`;
		if (visibleWidth(tailOnly) <= maxWidth) return tailOnly;

		const chars = Array.from(tailParts[0]!);
		let out = "";
		for (let i = chars.length - 1; i >= 0; i--) {
			const next = `${chars[i]}${out}`;
			if (visibleWidth(`…${next}`) > maxWidth) break;
			out = next;
		}
		return `…${out}`;
	}

	const chars = Array.from(displayPath);
	const half = Math.max(1, Math.floor((maxWidth - 1) / 2));
	const start = chars.slice(0, half).join("");
	const endBudget = Math.max(1, maxWidth - visibleWidth(start) - 1);
	let end = "";
	for (let i = chars.length - 1; i >= half; i--) {
		const next = `${chars[i]}${end}`;
		if (visibleWidth(next) > endBudget) break;
		end = next;
	}
	return `${start}…${end}`;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const SHELL_PATH_PREFIX_BOUNDARY = `(^|[\\s'"=:(,;\`{])`;
const SHELL_PATH_SUFFIX_BOUNDARY = `(?=$|[\\s'"\\),;&|><\`}:])`;

/**
 * Shorten absolute `cwd` and `$HOME` paths embedded inside a shell command or
 * generic argument string for display only (never mutates executed args).
 * Prefers `cwd`-relative paths for targets under `cwd`, and falls back to `~`
 * for other paths under `$HOME`.
 */
export function shortenShellCommandPaths(text: string, cwd?: string): string {
	let out = text;
	const home = homedir().replace(/[/\\]+$/, "");
	const absCwd = cwd ? resolvePath(expandHome(cwd)).replace(/[/\\]+$/, "") : "";

	if (absCwd && absCwd !== "/" && !/^[A-Za-z]:$/.test(absCwd)) {
		const cwdForms = [absCwd];
		const tildeCwd = shortenHome(absCwd);
		if (tildeCwd !== absCwd && tildeCwd !== "~") cwdForms.push(tildeCwd);
		const exactReplacement = absCwd === home ? "~" : ".";
		for (const form of cwdForms) {
			const escaped = escapeRegExp(form);
			// `<cwd>/<subpath>` -> `<subpath>`
			out = out.replace(
				new RegExp(`${SHELL_PATH_PREFIX_BOUNDARY}${escaped}[/\\\\](?=[^\\s'"\\),;&|><\`}:])`, "g"),
				"$1",
			);
			// `<cwd>` or `<cwd>/` at token end -> `.` (or `~` if cwd === home)
			out = out.replace(
				new RegExp(`${SHELL_PATH_PREFIX_BOUNDARY}${escaped}[/\\\\]?${SHELL_PATH_SUFFIX_BOUNDARY}`, "g"),
				`$1${exactReplacement}`,
			);
		}
	}

	if (home && home !== "/" && !/^[A-Za-z]:$/.test(home)) {
		const escapedHome = escapeRegExp(home);
		out = out.replace(
			new RegExp(`${SHELL_PATH_PREFIX_BOUNDARY}${escapedHome}(?=[/\\\\]|$|[\\s'"\\),;&|><\`}:])`, "g"),
			"$1~",
		);
	}

	return out;
}

/**
 * Shorten a file path for display: prefer a `cwd`-relative path when the target
 * lives inside `cwd`, otherwise shorten `$HOME` to `~`. Optionally middle-truncate
 * to fit `maxWidth` columns while still resolving the full absolute path for links.
 */
export function shortenDisplayPath(rawPath: string, cwd?: string, maxWidth?: number): string {
	const expanded = expandHome(rawPath);
	let display: string;
	if (cwd) {
		const absCwd = resolvePath(expandHome(cwd));
		const absTarget = resolvePath(absCwd, expanded);
		const rel = relativePath(absCwd, absTarget);
		if (rel === "") {
			display = ".";
		} else if (!rel.startsWith("..") && !isAbsolute(rel)) {
			display = rel.replace(/\\/g, "/");
		} else {
			display = shortenHome(absTarget);
		}
	} else {
		display = shortenHome(rawPath);
	}
	return maxWidth !== undefined ? middleTruncatePath(display, maxWidth) : display;
}

function formatStyledPath(
	rawPath: string,
	theme: ThemeLike,
	cwd?: string,
	maxWidth?: number,
): string {
	const display = shortenDisplayPath(rawPath, cwd, maxWidth);
	const styled = fg(theme, "accent", "text", display);
	try {
		if (!getCapabilities().hyperlinks) return styled;
		const expanded = expandHome(rawPath);
		const abs = cwd ? resolvePath(expandHome(cwd), expanded) : resolvePath(expanded);
		return hyperlink(styled, pathToFileURL(abs).href);
	} catch {
		return styled;
	}
}

function toCodemodeId(name: string): string {
	const id = name.replace(/[^A-Za-z0-9_$]/g, "_");
	return /^[0-9]/.test(id) ? `_${id}` : id;
}

/** Extract concise option badges from an optional `// @options: {...}` first line. */
export function parseCodemodeHeaderOptions(code: string): string[] {
	const firstLine = code.replace(/\r\n?/g, "\n").split("\n", 1)[0] ?? "";
	const match = OPTIONS_LINE_RE.exec(firstLine);
	if (!match) return [];
	try {
		const parsed = JSON.parse(match[1]!) as Record<string, unknown>;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
		const badges: string[] = [];
		if (typeof parsed.timeout_ms === "number" && Number.isFinite(parsed.timeout_ms)) {
			badges.push(`timeout ${formatDurationMs(parsed.timeout_ms)}`);
		}
		if (typeof parsed.max_output_tokens === "number" && Number.isFinite(parsed.max_output_tokens)) {
			badges.push(`max ${formatTokenBudget(parsed.max_output_tokens)}`);
		}
		return badges;
	} catch {
		return [];
	}
}

/** Build the header line for a `codemode` container card (`⚡ codemode · 3 calls`). */
export function formatCodemodeHeader(
	code: string | null,
	theme: ThemeLike,
	callCount?: number,
	progress?: CodemodeHeaderProgress,
): string {
	const badge = theme.bold(fg(theme, "accent", "toolTitle", "⚡"));
	const title = theme.bold(fg(theme, "toolTitle", "text", "codemode"));
	if (code === null) {
		return `${badge} ${title} ${fg(theme, "error", "toolDiffRemoved", "[invalid arg]")}`;
	}
	const dot = fg(theme, "muted", "dim", " · ");
	const parts = [`${badge} ${title}`];
	if (typeof callCount === "number" && callCount > 0) {
		if (
			progress?.isPartial &&
			typeof progress.done === "number" &&
			progress.done < callCount
		) {
			parts.push(
				fg(theme, "warning", "syntaxNumber", `${progress.done}/${callCount}`) +
					fg(theme, "muted", "dim", " done"),
			);
		} else {
			parts.push(
				fg(theme, "syntaxNumber", "muted", String(callCount)) +
					fg(theme, "muted", "dim", ` call${callCount === 1 ? "" : "s"}`),
			);
		}
	}
	if (typeof progress?.errors === "number" && progress.errors > 0) {
		parts.push(fg(theme, "error", "toolDiffRemoved", `${progress.errors} err`));
	}
	if (code) {
		const lookups = extractDiscoveryCallsFromCode(code);
		if (lookups.length > 0) {
			const preview = lookups.length === 1 ? lookups[0]! : `${lookups[0]!} (+${lookups.length - 1})`;
			parts.push(fg(theme, "accent", "muted", preview));
		}
	}
	for (const opt of parseCodemodeHeaderOptions(code)) {
		parts.push(fg(theme, "muted", "dim", opt));
	}
	return parts.join(dot);
}

function unescapeJsString(raw: string): string {
	let out = "";
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (ch !== "\\" || i + 1 >= raw.length) {
			out += ch;
			continue;
		}
		const next = raw[++i]!;
		switch (next) {
			case "n":
				out += "\n";
				break;
			case "r":
				out += "\r";
				break;
			case "t":
				out += "\t";
				break;
			case "\\":
			case "'":
			case '"':
			case "`":
			case "/":
				out += next;
				break;
			case "x": {
				const hex = raw.slice(i + 1, i + 3);
				if (/^[0-9a-fA-F]{2}$/.test(hex)) {
					out += String.fromCharCode(Number.parseInt(hex, 16));
					i += 2;
				} else {
					out += next;
				}
				break;
			}
			case "u": {
				if (raw[i + 1] === "{") {
					const end = raw.indexOf("}", i + 2);
					const hex = end > i + 2 ? raw.slice(i + 2, end) : "";
					if (/^[0-9a-fA-F]{1,6}$/.test(hex)) {
						out += String.fromCodePoint(Number.parseInt(hex, 16));
						i = end;
						break;
					}
				}
				const hex = raw.slice(i + 1, i + 5);
				if (/^[0-9a-fA-F]{4}$/.test(hex)) {
					out += String.fromCharCode(Number.parseInt(hex, 16));
					i += 4;
				} else {
					out += next;
				}
				break;
			}
			default:
				out += next;
				break;
		}
	}
	return out;
}

function skipWsAndComments(src: string, pos: number): number {
	let i = pos;
	while (i < src.length) {
		const c = src[i]!;
		if (c === " " || c === "\t" || c === "\n" || c === "\r") {
			i++;
			continue;
		}
		if (c === "/" && src[i + 1] === "/") {
			i += 2;
			while (i < src.length && src[i] !== "\n") i++;
			continue;
		}
		if (c === "/" && src[i + 1] === "*") {
			const end = src.indexOf("*/", i + 2);
			i = end === -1 ? src.length : end + 2;
			continue;
		}
		break;
	}
	return i;
}

function readJsQuoted(
	src: string,
	start: number,
	rawTemplate = false,
	bindings?: ReadonlyMap<string, string>,
): { value: string; end: number } | undefined {
	const quote = src[start];
	if (quote !== "'" && quote !== '"' && quote !== "`") return undefined;
	let i = start + 1;
	let raw = "";
	while (i < src.length) {
		const c = src[i]!;
		if (!rawTemplate && c === "\\") {
			raw += src.slice(i, Math.min(src.length, i + 2));
			i += 2;
			continue;
		}
		if (rawTemplate && c === "\\" && src[i + 1] === "`") {
			raw += "\\`";
			i += 2;
			continue;
		}
		if (quote === "`" && c === "$" && src[i + 1] === "{") {
			// Skip balanced template expression `${...}` and substitute known string bindings when possible.
			const exprStart = i + 2;
			let depth = 1;
			i += 2;
			while (i < src.length && depth > 0) {
				const ch = src[i]!;
				if (ch === "'" || ch === '"' || ch === "`") {
					const inner = readJsQuoted(src, i, false, bindings);
					i = inner ? inner.end : i + 1;
					continue;
				}
				if (ch === "{") depth++;
				else if (ch === "}") depth--;
				i++;
			}
			const expr = src.slice(exprStart, Math.max(exprStart, i - 1)).trim();
			const bound = bindings?.get(expr);
			raw += bound !== undefined ? (rawTemplate ? bound : bound.replace(/\\/g, "\\\\")) : "${…}";
			continue;
		}
		if (c === quote) {
			return { value: rawTemplate ? raw : unescapeJsString(raw), end: i + 1 };
		}
		raw += c;
		i++;
	}
	return undefined;
}

function skipBalancedValue(src: string, start: number): number {
	let i = start;
	let depth = 0;
	while (i < src.length) {
		i = skipWsAndComments(src, i);
		if (i >= src.length) break;
		const c = src[i]!;
		if (depth === 0 && (c === "," || c === "}" || c === ")" || c === "]")) break;
		if (src.startsWith("String.raw`", i)) {
			const q = readJsQuoted(src, i + "String.raw".length, true);
			i = q ? q.end : i + 11;
			continue;
		}
		if (c === "'" || c === '"' || c === "`") {
			const q = readJsQuoted(src, i, false);
			i = q ? q.end : i + 1;
			continue;
		}
		if (c === "{" || c === "[" || c === "(") depth++;
		else if (c === "}" || c === "]" || c === ")") {
			if (depth === 0) break;
			depth--;
		}
		i++;
	}
	return i;
}

function parseObjectLiteralArgs(
	src: string,
	openBrace: number,
	bindings?: ReadonlyMap<string, string>,
): { args: Record<string, unknown>; end: number } {
	const args: Record<string, unknown> = {};
	let i = openBrace + 1;
	while (i < src.length) {
		i = skipWsAndComments(src, i);
		if (i >= src.length) break;
		if (src[i] === "}") return { args, end: i + 1 };
		if (src[i] === ",") {
			i++;
			continue;
		}
		// Spread `...foo`
		if (src.startsWith("...", i)) {
			i = skipBalancedValue(src, i + 3);
			continue;
		}

		let key: string | undefined;
		if (src[i] === "'" || src[i] === '"') {
			const k = readJsQuoted(src, i, false);
			if (!k) break;
			key = k.value;
			i = k.end;
		} else {
			const idMatch = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(src.slice(i));
			if (!idMatch) {
				const next = skipBalancedValue(src, i);
				if (next <= i) break;
				i = next;
				continue;
			}
			key = idMatch[0];
			i += key.length;
		}

		i = skipWsAndComments(src, i);
		// Shorthand `{ path }` — value is a runtime variable, resolve from simple binding if known.
		if (src[i] !== ":") {
			const bound = bindings?.get(key);
			if (bound !== undefined) args[key] = bound;
			const next = skipBalancedValue(src, i);
			if (next <= i) break;
			i = next;
			continue;
		}
		i = skipWsAndComments(src, i + 1);

		if (src.startsWith("String.raw`", i)) {
			const q = readJsQuoted(src, i + "String.raw".length, true, bindings);
			if (q) {
				args[key] = q.value;
				i = skipBalancedValue(src, q.end);
				continue;
			}
		}
		if (src[i] === "'" || src[i] === '"' || src[i] === "`") {
			const q = readJsQuoted(src, i, false, bindings);
			if (q) {
				const after = skipWsAndComments(src, q.end);
				if (after >= src.length || src[after] === "," || src[after] === "}") {
					args[key] = q.value;
					i = after;
					continue;
				}
			}
		}
		if (src[i] === "[") {
			// Array of string literals (e.g. `patterns: ["a", "b"]`)
			let j = i + 1;
			const items: string[] = [];
			let allStrings = true;
			while (j < src.length) {
				j = skipWsAndComments(src, j);
				if (src[j] === "]") {
					j++;
					break;
				}
				if (src[j] === ",") {
					j++;
					continue;
				}
				if (src[j] === "'" || src[j] === '"' || src[j] === "`") {
					const q = readJsQuoted(src, j, false, bindings);
					if (q) {
						items.push(q.value);
						j = q.end;
						continue;
					}
				}
				allStrings = false;
				break;
			}
			if (allStrings) {
				args[key] = items;
				i = skipBalancedValue(src, j);
				continue;
			}
		}
		const litMatch = /^(?:true|false|-?\d+(?:\.\d+)?)\b/.exec(src.slice(i));
		if (litMatch) {
			const rawLit = litMatch[0];
			const after = skipWsAndComments(src, i + rawLit.length);
			if (after >= src.length || src[after] === "," || src[after] === "}") {
				args[key] = rawLit === "true" ? true : rawLit === "false" ? false : Number(rawLit);
				i = after;
				continue;
			}
		}
		const varMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)/.exec(src.slice(i));
		if (varMatch && bindings?.has(varMatch[1]!)) {
			const after = skipWsAndComments(src, i + varMatch[1]!.length);
			if (after >= src.length || src[after] === "," || src[after] === "}") {
				args[key] = bindings.get(varMatch[1]!)!;
				i = after;
				continue;
			}
		}
		const next = skipBalancedValue(src, i);
		if (next <= i) break;
		i = next;
	}
	return { args, end: i };
}

/**
 * Extract `tools.<name>({ ... })` calls and their literal arguments directly from
 * `args.code` so nested `toolSummary`, `command`, and `path` values stay intact
 * even when Pi's `execute.js` truncates `details.calls[].args` at 200 chars.
 * Resolves simple `const`/`let`/`var` string bindings used in template literals.
 */
export function extractCallsFromCode(code: string): ExtractedCodeCall[] {
	const calls: ExtractedCodeCall[] = [];
	const bindings = new Map<string, string>();
	let i = 0;
	while (i < code.length) {
		i = skipWsAndComments(code, i);
		if (i >= code.length) break;
		if (code.startsWith("String.raw`", i)) {
			const q = readJsQuoted(code, i + "String.raw".length, true, bindings);
			i = q ? q.end : i + 11;
			continue;
		}
		const c = code[i]!;
		if (c === "'" || c === '"' || c === "`") {
			const q = readJsQuoted(code, i, false, bindings);
			i = q ? q.end : i + 1;
			continue;
		}
		if (
			(i === 0 || !/[A-Za-z0-9_$]/.test(code[i - 1]!)) &&
			/^(?:const|let|var)\s+/.test(code.slice(i))
		) {
			const declMatch = /^(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*/.exec(code.slice(i));
			if (declMatch) {
				const varName = declMatch[1]!;
				const valPos = i + declMatch[0].length;
				let q: { value: string; end: number } | undefined;
				if (code.startsWith("String.raw`", valPos)) {
					q = readJsQuoted(code, valPos + "String.raw".length, true, bindings);
				} else if (code[valPos] === "'" || code[valPos] === '"' || code[valPos] === "`") {
					q = readJsQuoted(code, valPos, false, bindings);
				}
				if (q) {
					const after = skipWsAndComments(code, q.end);
					if (
						after >= code.length ||
						code[after] === ";" ||
						code[after] === "\n" ||
						code[after] === "," ||
						code[after] === "}" ||
						code.slice(q.end, after).includes("\n")
					) {
						if (!q.value.includes("${…}")) {
							bindings.set(varName, q.value);
						}
						i = q.end;
						continue;
					}
				}
			}
		}
		if (
			code.startsWith("tools.", i) &&
			(i === 0 || !/[A-Za-z0-9_$]/.test(code[i - 1]!))
		) {
			const afterDot = i + "tools.".length;
			const idMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)/.exec(code.slice(afterDot));
			if (idMatch) {
				const tool = idMatch[1]!;
				const openParen = skipWsAndComments(code, afterDot + tool.length);
				if (code[openParen] === "(") {
					const argStart = skipWsAndComments(code, openParen + 1);
					if (code[argStart] === "{") {
						const parsed = parseObjectLiteralArgs(code, argStart, bindings);
						calls.push({ tool, args: parsed.args });
					} else {
						calls.push({ tool, args: {} });
					}
					i = openParen + 1;
					continue;
				}
			}
		}
		i++;
	}
	return calls;
}

function formatApiDiscoveryArg(arg: string | Record<string, unknown>): string | undefined {
	if (typeof arg === "string") {
		const trimmed = arg.replace(/\s+/g, " ").trim();
		if (!trimmed) return undefined;
		return `"${trimmed.length > 28 ? `${trimmed.slice(0, 25)}…` : trimmed}"`;
	}
	const ns = typeof arg.namespace === "string" ? arg.namespace.trim() : "";
	const q = typeof arg.query === "string" ? arg.query.replace(/\s+/g, " ").trim() : "";
	if (ns && q) {
		const qClip = q.length > 24 ? `${q.slice(0, 21)}…` : q;
		return `${ns}: "${qClip}"`;
	}
	if (q) {
		return `"${q.length > 28 ? `${q.slice(0, 25)}…` : q}"`;
	}
	if (ns) {
		return `"${ns.length > 28 ? `${ns.slice(0, 25)}…` : ns}"`;
	}
	return undefined;
}

/**
 * Extract Pi 1.9.0 `api(...)` discovery calls from a codemode script so
 * lookup-only scripts still show a readable summary in the codemode header
 * when raw JS source is hidden. Ignores member calls like `client.api(...)`.
 */
export function extractDiscoveryCallsFromCode(code: string): string[] {
	if (!code || !code.includes("api")) return [];
	const out: string[] = [];
	let i = 0;
	while (i < code.length) {
		i = skipWsAndComments(code, i);
		if (i >= code.length) break;
		if (code.startsWith("String.raw`", i)) {
			const q = readJsQuoted(code, i + "String.raw".length, true);
			i = q ? q.end : i + 11;
			continue;
		}
		const c = code[i]!;
		if (c === "'" || c === '"' || c === "`") {
			const q = readJsQuoted(code, i, false);
			i = q ? q.end : i + 1;
			continue;
		}
		if (
			code.startsWith("api", i) &&
			(i === 0 || !/[A-Za-z0-9_$.]/.test(code[i - 1]!)) &&
			(i + 3 >= code.length || !/[A-Za-z0-9_$]/.test(code[i + 3]!))
		) {
			const openParen = skipWsAndComments(code, i + 3);
			if (code[openParen] === "(") {
				const formattedArgs: string[] = [];
				let pos = openParen + 1;
				while (pos < code.length) {
					pos = skipWsAndComments(code, pos);
					if (pos >= code.length || code[pos] === ")") {
						if (code[pos] === ")") pos++;
						break;
					}
					if (code[pos] === ",") {
						pos++;
						continue;
					}
					const ch = code[pos]!;
					if (ch === "'" || ch === '"' || ch === "`") {
						const q = readJsQuoted(code, pos, false);
						if (q) {
							const item = formatApiDiscoveryArg(q.value);
							if (item) formattedArgs.push(item);
							pos = q.end;
							continue;
						}
					} else if (ch === "{") {
						const parsed = parseObjectLiteralArgs(code, pos);
						const item = formatApiDiscoveryArg(parsed.args);
						if (item) formattedArgs.push(item);
						pos = parsed.end;
						continue;
					}
					const next = skipBalancedValue(code, pos);
					if (next <= pos) break;
					pos = next;
				}
				if (formattedArgs.length > 0) {
					const summary = `api(${formattedArgs.slice(0, 3).join(", ")}${formattedArgs.length > 3 ? ", …" : ""})`;
					if (!out.includes(summary)) out.push(summary);
				}
				i = pos;
				continue;
			}
		}
		i++;
	}
	return out;
}

/** Parse `details.calls[].args` JSON, tolerating Pi's 200-char truncation (`...` / `…`). */
export function parseCallArgsLenient(rawArgs: string): {
	parsed: Record<string, unknown>;
	truncatedKeys: Set<string>;
} {
	const truncatedKeys = new Set<string>();
	const trimmed = rawArgs.trim();
	if (!trimmed) return { parsed: {}, truncatedKeys };
	try {
		const val = JSON.parse(trimmed);
		if (val && typeof val === "object" && !Array.isArray(val)) {
			return { parsed: val as Record<string, unknown>, truncatedKeys };
		}
		return { parsed: {}, truncatedKeys };
	} catch {
		// Fall through to lenient extraction on truncated JSON previews.
	}

	const wasClipped = trimmed.endsWith("...") || trimmed.endsWith("…");
	const body = trimmed.replace(/(?:\.\.\.|…)$/, "");
	if (!body.startsWith("{")) return { parsed: {}, truncatedKeys };

	const parsed: Record<string, unknown> = {};
	let i = 1;
	while (i < body.length) {
		while (i < body.length && (body[i] === " " || body[i] === "," || body[i] === "\n")) i++;
		if (body[i] !== '"') break;
		const keyQ = readJsQuoted(body, i, false);
		if (!keyQ) break;
		const key = keyQ.value;
		i = keyQ.end;
		while (i < body.length && body[i] === " ") i++;
		if (body[i] !== ":") break;
		i++;
		while (i < body.length && body[i] === " ") i++;
		if (i >= body.length) break;

		if (body[i] === '"') {
			const valQ = readJsQuoted(body, i, false);
			if (valQ) {
				parsed[key] = valQ.value;
				i = valQ.end;
				continue;
			}
			// Truncated mid-string at the end of the 200-char preview
			const partial = unescapeJsString(body.slice(i + 1).replace(/\\$/, ""));
			parsed[key] = partial;
			truncatedKeys.add(key);
			break;
		}
		const primMatch = /^(?:true|false|null|-?\d+(?:\.\d+)?)/.exec(body.slice(i));
		if (primMatch) {
			const tok = primMatch[0];
			parsed[key] = tok === "true" ? true : tok === "false" ? false : tok === "null" ? null : Number(tok);
			i += tok.length;
			continue;
		}
		// Nested object/array inside truncated JSON: skip balanced region if complete.
		const next = skipBalancedValue(body, i);
		if (next <= i) break;
		const slice = body.slice(i, next);
		try {
			parsed[key] = JSON.parse(slice);
		} catch {
			// ignore truncated nested structure
		}
		i = next;
	}
	return { parsed, truncatedKeys };
}

function matchesCodeTemplate(codeVal: string, runtimeVal: string, isTruncated: boolean): boolean {
	if (!codeVal.includes("${…}")) {
		return isTruncated ? codeVal.startsWith(runtimeVal) : codeVal === runtimeVal;
	}
	const parts = codeVal.split("${…}");
	if (parts[0] && !runtimeVal.startsWith(parts[0])) return false;
	let pos = parts[0]?.length ?? 0;
	for (let idx = 1; idx < parts.length; idx++) {
		const part = parts[idx]!;
		if (!part) continue;
		const found = runtimeVal.indexOf(part, pos);
		if (found === -1) {
			// On a truncated runtime string, allow the final unmatched segment to be a prefix match at the tail.
			if (isTruncated && pos < runtimeVal.length && part.startsWith(runtimeVal.slice(pos))) {
				return true;
			}
			return false;
		}
		pos = found + part.length;
	}
	if (!isTruncated) {
		const lastPart = parts[parts.length - 1]!;
		if (lastPart && !runtimeVal.endsWith(lastPart)) return false;
	}
	return true;
}

function finalizeTruncatedFallback(
	args: Record<string, unknown>,
	truncatedKeys: ReadonlySet<string>,
): Record<string, unknown> {
	if (truncatedKeys.size === 0) return args;
	const out: Record<string, unknown> = { ...args };
	for (const key of truncatedKeys) {
		const val = out[key];
		if (typeof val === "string" && val.length > 0 && !val.endsWith("…")) {
			out[key] = `${val}…`;
		}
	}
	return out;
}

function normalizeCodemodeToolKey(name: string): string {
	const stripped = name.startsWith("tools.") ? name.slice("tools.".length) : name;
	return stripped.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function resolveMergedCallArgs(
	call: CodemodeCallRecord,
	extracted: readonly ExtractedCodeCall[],
	usedIndices: Set<number>,
): Record<string, unknown> {
	const { parsed: runtimeArgs, truncatedKeys } = parseCallArgsLenient(call.args ?? "");
	const callId = toCodemodeId(call.name);
	const candidates: number[] = [];
	for (let idx = 0; idx < extracted.length; idx++) {
		if (usedIndices.has(idx)) continue;
		const item = extracted[idx]!;
		if (item.tool === call.name || item.tool === callId) {
			candidates.push(idx);
		}
	}
	// Pi 1.9.0 lets codemode scripts invoke tools with different case or punctuation
	// (e.g. `tools.Bash` or `tools.MCP__Docs__search`); fall back to relaxed key matching.
	if (candidates.length === 0) {
		const relaxedCallKey = normalizeCodemodeToolKey(call.name);
		if (relaxedCallKey) {
			for (let idx = 0; idx < extracted.length; idx++) {
				if (usedIndices.has(idx)) continue;
				const item = extracted[idx]!;
				if (normalizeCodemodeToolKey(item.tool) === relaxedCallKey) {
					candidates.push(idx);
				}
			}
		}
	}

	let bestIdx: number | undefined;
	for (const idx of candidates) {
		const codeArgs = extracted[idx]!.args;
		let compatible = true;
		for (const [k, rv] of Object.entries(runtimeArgs)) {
			if (SUMMARY_META_KEYS.has(k) || !(k in codeArgs)) continue;
			const cv = codeArgs[k];
			if (typeof rv === "string" && typeof cv === "string") {
				if (!matchesCodeTemplate(cv, rv, truncatedKeys.has(k))) {
					compatible = false;
					break;
				}
			} else if (typeof rv === "number" && typeof cv === "number" && rv !== cv) {
				compatible = false;
				break;
			}
		}
		if (compatible) {
			bestIdx = idx;
			break;
		}
	}
	if (bestIdx === undefined && candidates.length === 1) {
		bestIdx = candidates[0];
	}
	if (bestIdx === undefined) return finalizeTruncatedFallback(runtimeArgs, truncatedKeys);

	usedIndices.add(bestIdx);
	const merged: Record<string, unknown> = { ...extracted[bestIdx]!.args };
	const unresolvedTruncated = new Set<string>();
	for (const [k, rv] of Object.entries(runtimeArgs)) {
		if (
			truncatedKeys.has(k) &&
			typeof rv === "string" &&
			typeof merged[k] === "string" &&
			!(merged[k] as string).includes("${…}") &&
			(merged[k] as string).startsWith(rv)
		) {
			continue;
		}
		merged[k] = rv;
		if (truncatedKeys.has(k)) unresolvedTruncated.add(k);
	}
	return finalizeTruncatedFallback(merged, unresolvedTruncated);
}

function formatStatusIcon(status: CodemodeCallRecord["status"], theme: ThemeLike): string {
	switch (status) {
		case "running":
			return theme.bold(fg(theme, "warning", "accent", "…"));
		case "ok":
			return theme.bold(fg(theme, "success", "toolDiffAdded", "✓"));
		case "error":
			return theme.bold(fg(theme, "error", "toolDiffRemoved", "✗"));
		case "cancelled":
			return fg(theme, "muted", "dim", "⊘");
	}
}

function pickStr(args: Record<string, unknown>, keys: readonly string[]): string | undefined {
	for (const k of keys) {
		const v = args[k];
		if (typeof v === "string" && v.length > 0) return v;
	}
	return undefined;
}

function pickNum(args: Record<string, unknown>, keys: readonly string[]): number | undefined {
	for (const k of keys) {
		const v = args[k];
		if (typeof v === "number" && Number.isFinite(v)) return v;
	}
	return undefined;
}

function formatReadRange(offset: number | undefined, limit: number | undefined): string {
	if (offset === undefined && limit === undefined) return "";
	const start = offset ?? 1;
	if (limit === undefined) return `:${start}`;
	const end = start + limit - 1;
	return `:${start}${end >= start ? `-${end}` : ""}`;
}

function formatToolDisplayName(rawName: string): string {
	const clean = rawName.startsWith("tools.") ? rawName.slice("tools.".length) : rawName;
	const mcpMatch = /^mcp__(.+?)__(.+)$/i.exec(clean);
	if (mcpMatch) return `${mcpMatch[1]}/${mcpMatch[2]}`;
	return clean;
}

function formatGenericCallBody(
	label: string,
	args: Record<string, unknown>,
	rawFallback: string,
	expanded: boolean,
	theme: ThemeLike,
	cwd?: string,
): string {
	const title = theme.bold(fg(theme, "toolTitle", "text", label));
	const entries = Object.entries(args).filter(
		([k, v]) => !SUMMARY_META_KEYS.has(k) && v !== undefined && v !== null && v !== "",
	);
	if (entries.length === 0) {
		if (rawFallback && !rawFallback.trim().startsWith("{")) {
			return `${title} ${fg(theme, "accent", "muted", shortenShellCommandPaths(rawFallback.trim(), cwd))}`;
		}
		return title;
	}
	const maxEntries = expanded ? entries.length : 3;
	const parts = entries.slice(0, maxEntries).map(([k, v]) => {
		let valStr: string;
		if (typeof v === "string") {
			const clean = shortenShellCommandPaths(v.replace(/\s+/g, " ").trim(), cwd);
			valStr =
				!expanded && clean.length > 48 ? `"${clean.slice(0, 45)}…"` : `"${clean}"`;
		} else if (Array.isArray(v)) {
			const joined = shortenShellCommandPaths(v.map(String).join(", "), cwd);
			valStr = `[${!expanded && joined.length > 40 ? `${joined.slice(0, 37)}…` : joined}]`;
		} else {
			const s = JSON.stringify(v) ?? String(v);
			valStr = !expanded && s.length > 32 ? `${s.slice(0, 29)}…` : s;
		}
		return `${fg(theme, "toolOutput", "muted", k)} ${fg(theme, "accent", "text", valStr)}`;
	});
	let tail = parts.join(fg(theme, "muted", "dim", ", "));
	if (entries.length > maxEntries) tail += fg(theme, "muted", "dim", " …");
	return `${title} ${tail}`;
}

/** Format one nested call to look like Pi's native single tool call (`$ cmd`, `read path:1-50`, etc.). */
export function formatSingleNestedCallBody(
	rawName: string,
	args: Record<string, unknown>,
	rawArgsFallback: string,
	expanded: boolean,
	theme: ThemeLike,
	highlight?: Highlighter,
	cwd?: string,
	lineBudget?: number,
): string {
	const cleanName = rawName.startsWith("tools.") ? rawName.slice("tools.".length) : rawName;
	const lowerName = cleanName.toLowerCase();

	if (lowerName === "bash" || lowerName === "powershell") {
		const rawCmd = pickStr(args, ["command", "cmd"]);
		if (rawCmd) {
			const prompt = lowerName === "powershell" ? "PS>" : "$";
			const lang = lowerName === "powershell" ? "powershell" : "bash";
			const shortenedCmd = shortenShellCommandPaths(rawCmd, cwd);
			const lines = shortenedCmd.replace(/\r\n?/g, "\n").split("\n");
			while (lines.length > 0 && lines[0]!.trim() === "") lines.shift();
			while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
			if (lines.length > 0) lines[0] = lines[0]!.trimStart();
			if (lines.length > 0) {
				let displayCmd = lines.join("\n");
				let hiddenLines = 0;
				if (!expanded) {
					const maxLineChars =
						lineBudget !== undefined
							? Math.min(COLLAPSED_BASH_LINE_CHARS, Math.max(20, lineBudget - prompt.length - 1))
							: COLLAPSED_BASH_LINE_CHARS;
					const clipped = lines.slice(0, COLLAPSED_BASH_MAX_LINES).map((line) =>
						line.length > maxLineChars ? `${line.slice(0, maxLineChars - 1)}…` : line,
					);
					hiddenLines = Math.max(0, lines.length - COLLAPSED_BASH_MAX_LINES);
					displayCmd = clipped.join("\n");
				}
				const formatted =
					formatShellCommandCall(
						{ command: displayCmd, timeout: pickNum(args, ["timeout"]) },
						prompt,
						lang,
						theme,
						highlight,
					) ?? `${theme.bold(fg(theme, "accent", "toolTitle", prompt))} ${displayCmd}`;
				const indented = formatted
					.split("\n")
					.map((l, idx) => (idx === 0 ? l : `  ${l}`))
					.join("\n");
				return hiddenLines > 0
					? `${indented}\n  ${formatCodemodeExpandHint(`+${hiddenLines} lines`, theme)}`
					: indented;
			}
		}
	}

	if (lowerName === "ls") {
		const p = pickStr(args, ["path", "directory"]);
		if (p) {
			const pathBudget =
				lineBudget !== undefined ? Math.max(12, lineBudget - visibleWidth("ls ")) : undefined;
			return `${theme.bold(fg(theme, "toolTitle", "text", "ls"))} ${formatStyledPath(p, theme, cwd, pathBudget)}`;
		}
	}

	if (lowerName === "read") {
		const p = pickStr(args, ["path", "file_path"]);
		if (p) {
			const range = formatReadRange(pickNum(args, ["offset"]), pickNum(args, ["limit"]));
			const rangeStyled = range ? fg(theme, "warning", "syntaxNumber", range) : "";
			const pathBudget =
				lineBudget !== undefined
					? Math.max(12, lineBudget - visibleWidth("read ") - visibleWidth(range))
					: undefined;
			return `${theme.bold(fg(theme, "toolTitle", "text", "read"))} ${formatStyledPath(p, theme, cwd, pathBudget)}${rangeStyled}`;
		}
	}

	if (lowerName === "write" || lowerName === "edit") {
		const p = pickStr(args, ["path", "file_path"]);
		if (p) {
			const editsCount = Array.isArray(args.edits) ? args.edits.length : 0;
			const plainSuffix = lowerName === "edit" && editsCount > 1 ? ` (${editsCount} edits)` : "";
			const suffix = plainSuffix ? fg(theme, "muted", "dim", plainSuffix) : "";
			const pathBudget =
				lineBudget !== undefined
					? Math.max(12, lineBudget - visibleWidth(`${lowerName} `) - visibleWidth(plainSuffix))
					: undefined;
			return `${theme.bold(fg(theme, "toolTitle", "text", lowerName))} ${formatStyledPath(p, theme, cwd, pathBudget)}${suffix}`;
		}
	}

	const displayName = formatToolDisplayName(cleanName);

	if (
		lowerName === "grep" ||
		lowerName === "find" ||
		/^mcp__[^_]+__(?:grep|find_files|multi_grep)$/i.test(cleanName)
	) {
		const label = theme.bold(fg(theme, "toolTitle", "text", displayName));
		const patterns = Array.isArray(args.patterns) ? args.patterns.map(String) : undefined;
		const query =
			pickStr(args, ["query", "pattern"]) ?? (patterns && patterns.length > 0 ? patterns.join(" | ") : undefined);
		const constraints = pickStr(args, ["constraints"]);
		const searchPath = pickStr(args, ["path", "directory"]);
		if (query || searchPath) {
			const qPart = query ? ` ${fg(theme, "accent", "text", `"${query}"`)}` : "";
			const cPart = constraints ? ` ${fg(theme, "warning", "muted", constraints)}` : "";
			const fixedWidth =
				visibleWidth(displayName) +
				(query ? visibleWidth(` "${query}"`) : 0) +
				(constraints ? visibleWidth(` ${constraints}`) : 0) +
				visibleWidth(" in ");
			const pathBudget =
				lineBudget !== undefined ? Math.max(12, lineBudget - fixedWidth) : undefined;
			const pPart = searchPath
				? `${fg(theme, "muted", "toolOutput", " in ")}${formatStyledPath(searchPath, theme, cwd, pathBudget)}`
				: "";
			return `${label}${qPart}${cPart}${pPart}`;
		}
	}

	if (
		lowerName === "web_search" ||
		lowerName === "x_search" ||
		lowerName === "source_check" ||
		lowerName === "fetch_content" ||
		lowerName === "get_search_content"
	) {
		const label = theme.bold(fg(theme, "toolTitle", "text", displayName));
		const queries = Array.isArray(args.queries) ? args.queries.map(String) : undefined;
		const urls = Array.isArray(args.urls) ? args.urls.map(String) : undefined;
		const primary =
			pickStr(args, ["query", "claim", "url", "findText", "responseId"]) ??
			(queries && queries.length > 0 ? queries.join(" | ") : undefined) ??
			(urls && urls.length > 0 ? urls.join(", ") : undefined);
		if (primary) {
			const shown = !expanded && primary.length > 80 ? `${primary.slice(0, 77)}…` : primary;
			return `${label} ${fg(theme, "accent", "text", `"${shown}"`)}`;
		}
	}

	if (
		lowerName === "models.classify" ||
		lowerName === "classify" ||
		lowerName === "models.generateimages" ||
		lowerName === "generateimages"
	) {
		const isImage = lowerName.includes("image");
		const icon = isImage ? "🖼" : "✨";
		const labelText = isImage ? "generateImages" : "classify";
		const targetModel =
			pickStr(args, ["model", "id"]) ??
			(rawArgsFallback.trim() && !rawArgsFallback.trim().startsWith("{")
				? rawArgsFallback.trim()
				: "");
		const title = `${fg(theme, "accent", "toolTitle", icon)} ${theme.bold(fg(theme, "toolTitle", "text", labelText))}`;
		return targetModel ? `${title} ${fg(theme, "accent", "muted", targetModel)}` : title;
	}

	return formatGenericCallBody(displayName, args, rawArgsFallback, expanded, theme, cwd);
}

const REDUNDANT_SUMMARY_VERBS: Record<string, RegExp> = {
	read: /^(?:read|view|open|inspect|check|load|show|cat|get)\s+(?:(?:the\s+)?file\s+)?/i,
	edit: /^(?:edit|update|modify|patch)\s+(?:(?:the\s+)?file\s+)?/i,
	write: /^(?:write|create|save|overwrite)\s+(?:(?:the\s+)?file\s+)?/i,
	ls: /^(?:ls|list)\s+(?:(?:files\s+in|directory|dir)\s+)?/i,
};

function normalizePathForSummaryMatch(rawPath: string): string {
	return expandHome(rawPath.trim()).replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

/**
 * Detect nested path-tool `toolSummary` captions that merely repeat the file path
 * (and optional line number/range) already shown on the call row itself
 * (e.g. `Read lani-launcher-blood/platform/sys_os.c:1` above `✓ read ...:1-260`).
 */
export function isRedundantNestedToolSummary(
	rawName: string,
	summary: string,
	args: Record<string, unknown>,
	cwd?: string,
): boolean {
	const cleanName = rawName.startsWith("tools.") ? rawName.slice("tools.".length) : rawName;
	const lowerName = cleanName.toLowerCase();
	const verbRe = REDUNDANT_SUMMARY_VERBS[lowerName];
	if (!verbRe) return false;

	const rawPath = pickStr(args, lowerName === "ls" ? ["path", "directory"] : ["path", "file_path"]);
	if (!rawPath) return false;

	const trimmedSummary = summary.trim().replace(/\.$/, "");
	const withoutVerb = trimmedSummary.replace(verbRe, "");
	if (withoutVerb === trimmedSummary) return false;

	const withoutRange = withoutVerb
		.replace(
			/(?:(?::\d+(?:-\d+)?)|(?:\s*,?\s*\(?lines?\s+\d+(?:\s*[-\u2013]\s*\d+)?\)?)|(?:\s+around\s+line\s+\d+)|(?:\s+L\d+(?:-L?\d+)?))$/i,
			"",
		)
		.trim();
	const unwrapped = withoutRange.replace(/^[`"'](.+)[`"']$/, "$1").replace(/:\d+(?:-\d+)?$/, "").trim();
	if (!unwrapped) return false;

	const normTarget = normalizePathForSummaryMatch(unwrapped);
	if (!normTarget || normTarget === ".") return false;

	const candidates = new Set<string>([normalizePathForSummaryMatch(rawPath)]);
	if (cwd) {
		const expandedCwd = expandHome(cwd);
		const resolved = isAbsolute(expandHome(rawPath))
			? normalizePathForSummaryMatch(rawPath)
			: normalizePathForSummaryMatch(resolvePath(expandedCwd, rawPath));
		candidates.add(resolved);
		const rel = relativePath(expandedCwd, resolved).replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
		if (rel && !rel.startsWith("..")) {
			candidates.add(rel);
		}
	}

	for (const candidate of candidates) {
		if (!candidate) continue;
		if (
			candidate === normTarget ||
			candidate.endsWith(`/${normTarget}`) ||
			normTarget.endsWith(`/${candidate}`)
		) {
			return true;
		}
	}
	return false;
}

/**
 * Format all nested `details.calls` inside the `codemode` card so each call
 * renders like an individual Pi tool call with optional Codex-style `toolSummary`.
 */
export function formatCodemodeCalls(
	calls: readonly CodemodeCallRecord[],
	expanded: boolean,
	theme: ThemeLike,
	highlight?: Highlighter,
	options?: {
		extractedCalls?: readonly ExtractedCodeCall[];
		hintLine?: string;
		cwd?: string;
		width?: number;
	},
): string {
	const extracted = options?.extractedCalls ?? [];
	const usedIndices = new Set<number>();
	// Resolve in full chronological order first so collapsed slices still match accurate indices!
	const resolvedList = calls.map((call) => ({
		call,
		mergedArgs: resolveMergedCallArgs(call, extracted, usedIndices),
	}));

	const shown = expanded ? resolvedList : resolvedList.slice(-CALL_PREVIEW_COUNT);
	let hasMultiLineItem = false;

	const renderedItems = shown.map(({ call, mergedArgs }) => {
		const rawSummary = extractToolSummaryArg(mergedArgs);
		const summary =
			rawSummary && !isRedundantNestedToolSummary(call.name, rawSummary, mergedArgs, options?.cwd)
				? rawSummary
				: undefined;
		const duration = formatDurationMs(call.durationMs);
		const costStr = call.cost ? formatCost(call.cost) : "";
		const metaParts: string[] = [];
		const plainMetaParts: string[] = [];
		if (duration) {
			metaParts.push(fg(theme, "dim", "muted", duration));
			plainMetaParts.push(duration);
		}
		if (costStr) {
			metaParts.push(fg(theme, "syntaxNumber", "muted", costStr));
			plainMetaParts.push(costStr);
		}
		const metaSuffix = metaParts.length > 0 ? `  ${metaParts.join(" ")}` : "";
		const plainMetaSuffix = plainMetaParts.length > 0 ? `  ${plainMetaParts.join(" ")}` : "";
		// Reserve columns for `"✓ "` status prefix + trailing duration/cost so path calls stay on one line.
		const lineBudget =
			options?.width !== undefined
				? Math.max(20, options.width - 2 - visibleWidth(plainMetaSuffix))
				: undefined;
		const body = formatSingleNestedCallBody(
			call.name,
			mergedArgs,
			call.args ?? "",
			expanded,
			theme,
			highlight,
			options?.cwd,
			lineBudget,
		);

		const bodyLines = body.split("\n");
		bodyLines[bodyLines.length - 1] = `${bodyLines[bodyLines.length - 1]}${metaSuffix}`;
		const callLine = `${formatStatusIcon(call.status, theme)} ${bodyLines.join("\n")}`;

		const itemLines: string[] = [];
		if (summary) {
			hasMultiLineItem = true;
			itemLines.push(`  ${formatInlineToolSummary(summary, theme)}`);
		}
		if (bodyLines.length > 1) hasMultiLineItem = true;
		itemLines.push(callLine);

		if (call.error && (expanded || call.status === "error")) {
			hasMultiLineItem = true;
			const rawErrLines = call.error.replace(/\r\n?/g, "\n").trim().split("\n");
			const errSlice = expanded ? rawErrLines : rawErrLines.slice(0, 2);
			for (let idx = 0; idx < errSlice.length; idx++) {
				const prefix = idx === 0 ? "  ↳ " : "    ";
				itemLines.push(fg(theme, "error", "toolDiffRemoved", `${prefix}${errSlice[idx]}`));
			}
			if (!expanded && rawErrLines.length > 2) {
				itemLines.push(`    ${formatCodemodeExpandHint(`+${rawErrLines.length - 2} lines`, theme)}`);
			}
		}

		return itemLines.join("\n");
	});

	const blocks: string[] = [];
	if (shown.length < resolvedList.length && options?.hintLine) {
		blocks.push(options.hintLine);
	}
	blocks.push(renderedItems.join(hasMultiLineItem ? "\n\n" : "\n"));

	const priced = calls.filter((call) => typeof call.cost === "number" && call.cost > 0);
	if (priced.length > 1) {
		const total = priced.reduce((sum, call) => sum + (call.cost ?? 0), 0);
		blocks.push(
			`${fg(theme, "muted", "dim", "Model calls: ")}${fg(theme, "syntaxNumber", "muted", formatCost(total))}`,
		);
	}
	return blocks.join("\n\n");
}

/** Colorize script-level errors when `codemode` itself fails (`isError: true`). */
export function colorizeCodemodeError(rawOutput: string, theme: ThemeLike): string {
	if (!rawOutput) return "";
	const idx = rawOutput.indexOf("Script error:");
	const relevant = idx >= 0 ? rawOutput.slice(idx) : rawOutput;
	return relevant
		.split("\n")
		.map((line) => {
			if (!line) return "";
			if (/\x1b\[[0-9;]*m/.test(line)) return sanitizeLineSgrForBox(line);
			if (line.startsWith("Script error:")) {
				const msg = line.slice("Script error:".length);
				return (
					theme.bold(fg(theme, "error", "toolDiffRemoved", "Script error:")) +
					fg(theme, "error", "text", msg)
				);
			}
			const stackAt = /^(\s+at\s+)(.+?)(:\d+(?::\d+)?)(\)?)$/.exec(line);
			if (stackAt) {
				return (
					fg(theme, "muted", "dim", stackAt[1]!) +
					fg(theme, "error", "text", stackAt[2]!) +
					fg(theme, "syntaxNumber", "muted", stackAt[3]!) +
					fg(theme, "muted", "dim", stackAt[4]!)
				);
			}
			return fg(theme, "error", "toolOutput", line);
		})
		.join("\n");
}

const NOISY_RESULT_META_KEYS = new Set([
	"truncated",
	"exit_code",
	"exitCode",
	"wall_time_seconds",
	"wallTimeSeconds",
	"i",
	"index",
	"status",
]);

function extractReadableResultChunks(val: unknown): string[] {
	if (val === null || val === undefined) return [];
	if (typeof val === "string") {
		const cleaned = val.replace(/\r\n?/g, "\n").trimEnd();
		return cleaned.trim() ? [cleaned] : [];
	}
	if (typeof val === "number" || typeof val === "boolean") {
		return [String(val)];
	}
	if (Array.isArray(val)) {
		return val.flatMap((item) => extractReadableResultChunks(item));
	}
	if (typeof val === "object") {
		const rec = val as Record<string, unknown>;
		if (rec.status === "fulfilled" && "value" in rec) {
			return extractReadableResultChunks(rec.value);
		}
		if (rec.status === "rejected" && "reason" in rec) {
			return extractReadableResultChunks(rec.reason);
		}
		if (typeof rec.output === "string") {
			return extractReadableResultChunks(rec.output);
		}
		const nonMetaKeys = Object.keys(rec).filter((k) => !NOISY_RESULT_META_KEYS.has(k));
		if (
			nonMetaKeys.length === 1 &&
			(nonMetaKeys[0] === "stdout" || nonMetaKeys[0] === "text" || nonMetaKeys[0] === "value") &&
			typeof rec[nonMetaKeys[0]!] === "string"
		) {
			return extractReadableResultChunks(rec[nonMetaKeys[0]!]);
		}
		const entries = Object.entries(rec).filter(
			([k, v]) => !NOISY_RESULT_META_KEYS.has(k) && v !== undefined && v !== null && v !== "",
		);
		if (entries.length === 0) return [];
		const allTextBlobs = entries.every(
			([, v]) =>
				typeof v === "string" ||
				(typeof v === "object" &&
					v !== null &&
					("output" in (v as Record<string, unknown>) || "status" in (v as Record<string, unknown>))),
		);
		if (allTextBlobs) {
			return entries.flatMap(([, v]) => extractReadableResultChunks(v));
		}
		return entries.map(([k, v]) => {
			if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
				return `${k}: ${v}`;
			}
			return `${k}: ${JSON.stringify(v)}`;
		});
	}
	return [];
}

const CONSOLE_OUTPUT_BLOCK_RE = /\n?<console_output>\n?([\s\S]*?)\n?<\/console_output>\s*/g;
const TS_SIGNATURE_LINE_RE =
	/^(?:declare\s+(?:function|const|namespace|interface|type)\b|interface\s+\w|type\s+\w+\s*=|tools\.\w+\()/m;

function splitConsoleOutput(rawOutput: string): { mainText: string; consoleText: string } {
	const consoleChunks: string[] = [];
	const mainText = rawOutput.replace(CONSOLE_OUTPUT_BLOCK_RE, (_match, inner: string) => {
		const trimmed = inner.replace(/\r\n?/g, "\n").trim();
		if (trimmed) consoleChunks.push(trimmed);
		return "\n";
	});
	return {
		mainText,
		consoleText: consoleChunks.join("\n").trim(),
	};
}

/**
 * Unwrap raw `codemode` return payloads (`Promise.allSettled` arrays, `{ output }`
 * objects, `==> text k/N <==` chunks, and `Full output:` footers) into clean
 * human-readable text lines without leaking JS glue variable names.
 */
export function unwrapCodemodeOutputText(rawOutput: string, cwd?: string): string {
	if (!rawOutput) return "";
	let cleaned = rawOutput
		.replace(/\r\n?/g, "\n")
		.replace(/^==> text \d+\/\d+ <==[ \t]*\n?/gm, "")
		.replace(/\n?Full output:\s+\S+[ \t]*$/gm, "")
		.replace(/\n?\[Output truncated[^\n]*\][ \t]*$/gm, "")
		.trim();
	if (!cleaned || cleaned === "undefined" || cleaned === "null" || cleaned === "{}" || cleaned === "[]") {
		return "";
	}
	if (cleaned.startsWith("{") || cleaned.startsWith("[")) {
		try {
			const parsed = JSON.parse(cleaned) as unknown;
			const chunks = extractReadableResultChunks(parsed);
			cleaned = chunks.join("\n").trim();
		} catch {
			// Keep cleaned plain text if it is not valid JSON.
		}
	}
	if (!cleaned) return "";
	return shortenShellCommandPaths(cleaned, cwd);
}

function highlightCodemodeBlock(
	text: string,
	lang: string,
	theme: ThemeLike,
	highlight?: Highlighter,
): string | undefined {
	if (!highlight) return undefined;
	try {
		const lines = highlight(text, lang);
		if (Array.isArray(lines) && lines.length > 0) {
			return lines.map((line) => sanitizeLineSgrForBox(line)).join("\n");
		}
	} catch {
		// Fall back to default coloring.
	}
	return undefined;
}

/**
 * Style overflow / `ctrl+o to expand` hints so they stand cleanly apart from
 * `toolOutput` (which maps to `muted` on Pi's default dark theme).
 */
export function formatCodemodeExpandHint(
	summaryText: string,
	theme: ThemeLike,
	expandKey?: string,
): string {
	if (!expandKey) {
		return theme.italic(fg(theme, "dim", "muted", `… (${summaryText})`));
	}
	return (
		theme.italic(fg(theme, "dim", "muted", `… (${summaryText}, `)) +
		fg(theme, "accent", "mdLink", expandKey) +
		theme.italic(fg(theme, "dim", "muted", " to expand)"))
	);
}

const EARLIER_CALLS_HINT_RE = /^(?:\.\.\.|…)\s*\((\d+\s+earlier calls),\s*(.+?)\s+to expand\)$/i;

function restyleEarlierCallsHint(rawHintLine: string, theme: ThemeLike): string {
	const plain = rawHintLine.replace(SGR_STRIP_RE, "").trim();
	const match = EARLIER_CALLS_HINT_RE.exec(plain);
	if (!match) return rawHintLine;
	return formatCodemodeExpandHint(match[1]!, theme, match[2]!);
}

function formatExpandedScriptSection(
	code: string,
	theme: ThemeLike,
	highlight?: Highlighter,
): string {
	const cleaned = code.replace(/\r\n?/g, "\n").replace(/\t/g, "  ").trimEnd();
	if (!cleaned.trim()) return "";
	const rawLines = cleaned.split("\n");
	const slice = rawLines.slice(0, EXPANDED_OUTPUT_MAX_LINES);
	const highlighted = highlightCodemodeBlock(slice.join("\n"), "javascript", theme, highlight);
	const bodyLines = highlighted
		? highlighted.split("\n")
		: slice.map((line) => fg(theme, "toolOutput", "muted", line));
	const body = bodyLines.map((l) => `  ${l}`).join("\n");
	const remaining = rawLines.length - slice.length;
	const moreLine =
		remaining > 0 ? `\n  ${formatCodemodeExpandHint(`+${remaining} lines`, theme)}` : "";
	return `  ${fg(theme, "dim", "muted", "--- script ---")}\n${body}${moreLine}`;
}

function formatIndentedPreviewSection(
	title: string,
	text: string,
	expanded: boolean,
	theme: ThemeLike,
	highlight?: Highlighter,
	options?: { width?: number; preferTypeScript?: boolean },
): string {
	const rawLines = text.split("\n");
	while (rawLines.length > 0 && rawLines[0]!.trim() === "") rawLines.shift();
	while (rawLines.length > 0 && rawLines[rawLines.length - 1]!.trim() === "") rawLines.pop();
	if (rawLines.length === 0) return "";

	const header = `  ${fg(theme, "dim", "muted", title)}`;
	const maxLines = expanded ? EXPANDED_OUTPUT_MAX_LINES : COLLAPSED_OUTPUT_MAX_LINES;
	const maxCols =
		!expanded && options?.width !== undefined
			? Math.max(20, options.width - 2)
			: !expanded
				? COLLAPSED_BASH_LINE_CHARS
				: undefined;

	const slice = rawLines.slice(0, maxLines).map((line) => {
		if (maxCols === undefined) return line;
		const plain = line.replace(SGR_STRIP_RE, "");
		if (visibleWidth(plain) <= maxCols) return line;
		const chars = Array.from(plain);
		let out = "";
		for (const ch of chars) {
			if (visibleWidth(`${out}${ch}…`) > maxCols) break;
			out += ch;
		}
		return `${out}…`;
	});

	const joined = slice.join("\n");
	const useTs = Boolean(options?.preferTypeScript) || TS_SIGNATURE_LINE_RE.test(joined);
	const colored =
		(useTs ? highlightCodemodeBlock(joined, "typescript", theme, highlight) : undefined) ??
		colorizeShellOutput(joined, theme, highlight);
	const body = (colored || joined)
		.split("\n")
		.map((l) => `  ${l}`)
		.join("\n");

	const remaining = rawLines.length - slice.length;
	const moreLine =
		remaining > 0
			? `\n  ${formatCodemodeExpandHint(
					`+${remaining} lines`,
					theme,
					expanded ? undefined : "ctrl+o",
				)}`
			: "";
	return `${header}\n${body}${moreLine}`;
}

/** Format the Option 1 `--- output ---` (and optional `--- console ---`) preview inside a `codemode` result card. */
export function formatCodemodeOutputPreview(
	rawOutput: string,
	expanded: boolean,
	theme: ThemeLike,
	highlight?: Highlighter,
	options?: { cwd?: string; width?: number; preferTypeScript?: boolean },
): string {
	if (!rawOutput) return "";
	const { mainText, consoleText } = splitConsoleOutput(rawOutput);
	const sections: string[] = [];

	const unwrappedMain = unwrapCodemodeOutputText(mainText, options?.cwd);
	if (unwrappedMain) {
		const mainSection = formatIndentedPreviewSection(
			"--- output ---",
			unwrappedMain,
			expanded,
			theme,
			highlight,
			{ width: options?.width, preferTypeScript: options?.preferTypeScript },
		);
		if (mainSection) sections.push(mainSection);
	}

	if (consoleText) {
		const cleanedConsole = shortenShellCommandPaths(consoleText, options?.cwd);
		const consoleSection = formatIndentedPreviewSection(
			"--- console ---",
			cleanedConsole,
			expanded,
			theme,
			highlight,
			{ width: options?.width, preferTypeScript: false },
		);
		if (consoleSection) sections.push(consoleSection);
	}

	return sections.join("\n\n");
}

function countCodemodeResultImages(
	result: { content?: Array<{ type?: string }> } | undefined,
): number {
	if (!result || !Array.isArray(result.content)) return 0;
	let count = 0;
	for (const item of result.content) {
		if (item?.type === "image") count += 1;
	}
	return count;
}

function extractCodemodeOutputText(
	result: { content?: Array<{ type?: string; text?: string }> } | undefined,
): string {
	if (!result || !Array.isArray(result.content)) return "";
	const [first, ...rest] = result.content;
	const hasHeader =
		first?.type === "text" && typeof first.text === "string" && SCRIPT_HEADER_RE.test(first.text);
	const items = hasHeader ? rest : result.content;
	return items
		.filter((c) => c?.type === "text")
		.map((c) => sanitizeShellTextKeepSgr(c.text || ""))
		.join("\n")
		.trim()
		.replace(/\t/g, "   ");
}

function getComponentText(comp: unknown): string | undefined {
	if (!comp || typeof comp !== "object") return undefined;
	const text = (comp as { text?: unknown }).text;
	return typeof text === "string" ? text : undefined;
}

function isTimerTextComponent(comp: unknown): boolean {
	const raw = getComponentText(comp);
	if (!raw) return false;
	const plain = raw.replace(SGR_STRIP_RE, "").replace(TAG_STRIP_RE, "").trim();
	return TIMER_TEXT_RE.test(plain);
}

class CodemodeCallsComponent implements Component {
	private cachedWidth?: number;
	private cachedLines?: string[];
	constructor(private readonly renderText: (width: number) => string) {}
	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}
	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
		const lines = [...new Text(this.renderText(width), 0, 0).render(width)];
		this.cachedWidth = width;
		this.cachedLines = lines;
		return lines;
	}
}

/**
 * Create a Pi `ToolRendererResolver` that renders `codemode` as a clean container
 * frame holding individual single-tool-call items (with per-call `toolSummary`s),
 * hiding both raw JavaScript glue code and raw return values (`tuiText`).
 */
export function createCodemodeToolRendererResolver(
	getHighlighter: () => Highlighter,
): ToolRendererResolver & { clearRefreshes(): void } {
	// A replacement runtime may already have scheduled refreshes when the old one shuts down.
	const pendingRefreshes = new Set<NodeJS.Timeout>();
	const resolve: ToolRendererResolver = (toolName, next) => {
		const base = next();
		if (toolName !== "codemode" || !base) {
			return base;
		}

		return {
			renderShell: base.renderShell,
			renderCall: base.renderCall
				? (args, theme, context) => {
						const comp = base.renderCall!(args, theme, context);
						if (!state.enabled || !state.shell) return comp;
						try {
							const container = getTargetContainer(comp);
							if (!container || container.children.length === 0) return comp;

							const rec = args && typeof args === "object" ? (args as { code?: unknown }) : undefined;
							const code = typeof rec?.code === "string" ? rec.code : null;
							const renderState = getCodemodeState(context);
							const previous = renderState?.writing;
							if (previous?.timer) {
								clearTimeout(previous.timer);
								pendingRefreshes.delete(previous.timer);
							}
							if (renderState) renderState.writing = undefined;
							if (renderState && context.argsComplete === false && context.isPartial && !context.executionStarted && !context.isError) {
								const source = code ?? "";
								const updatedAt = previous?.code === source ? previous.updatedAt : Date.now();
								renderState.writing = { code: source, updatedAt };
								if (!context.expanded) {
									const row = writingHeader(renderState.writing, theme as ThemeLike, context.invalidate, pendingRefreshes);
									container.children.splice(0, container.children.length, row);
									comp.invalidate();
									return comp;
								}
							}
							let extractedCalls: ExtractedCodeCall[] = [];
							if (code !== null) {
								if (renderState && renderState.code === code && renderState.extractedCalls) {
									extractedCalls = renderState.extractedCalls;
								} else {
									extractedCalls = extractCallsFromCode(code);
									if (renderState) {
										renderState.code = code;
										renderState.extractedCalls = extractedCalls;
									}
								}
							}

							const count =
								renderState?.runtimeCallCount !== undefined
									? context?.isPartial
										? Math.max(renderState.runtimeCallCount, extractedCalls.length)
										: renderState.runtimeCallCount
									: extractedCalls.length;
							const header = formatCodemodeHeader(code, theme as ThemeLike, count, {
								done: renderState?.runtimeDoneCount,
								running: renderState?.runtimeRunningCount,
								errors: renderState?.runtimeErrorCount,
								isPartial: Boolean(context?.isPartial),
							});
							const inlineSummary = !hasOuterToolSummary(comp)
								? extractToolSummaryArg(args)
								: undefined;
							const titleText = inlineSummary
								? `${formatInlineToolSummary(inlineSummary, theme as ThemeLike)}\n\n${header}`
								: header;

							if (isSettableText(container.children[0])) {
								container.children[0].setText(titleText);
							}
							// Hide raw JavaScript source when collapsed; reveal highlighted source on Ctrl+O expand.
							if (container.children.length > 1) {
								container.children.splice(1);
							}
							if (context?.expanded && code && code.trim()) {
								const scriptSection = formatExpandedScriptSection(
									code,
									theme as ThemeLike,
									getHighlighter(),
								);
								if (scriptSection) {
									container.children.push(new Spacer(1));
									container.children.push(new Text(scriptSection, 0, 0));
								}
							}
							(comp as { invalidate?: () => void }).invalidate?.();
						} catch {
							// Never break Pi's built-in call rendering.
						}
						return comp;
					}
				: undefined,
			renderResult: base.renderResult
				? (result, options, theme, context) => {
						const comp = base.renderResult!(result, options, theme, context);
						if (!comp || !state.enabled || !state.shell) return comp;
						try {
							const container = getTargetContainer(comp);
							if (!container) return comp;

							const details = result.details as
								| { calls?: CodemodeCallRecord[]; fullOutputPath?: unknown }
								| undefined;
							const calls = Array.isArray(details?.calls) ? details!.calls! : [];
							const fullOutputPath =
								typeof details?.fullOutputPath === "string" ? details.fullOutputPath.trim() : "";
							const renderState = getCodemodeState(context);
							if (renderState && calls.length > 0) {
								renderState.runtimeCallCount = calls.length;
								renderState.runtimeRunningCount = calls.filter((c) => c.status === "running").length;
								renderState.runtimeErrorCount = calls.filter((c) => c.status === "error").length;
								renderState.runtimeDoneCount = calls.length - renderState.runtimeRunningCount;
							}

							// Preserve Pi's localized `... (N earlier calls, <keyHint>)` line & restyle its expand hint.
							const themeLike = theme as ThemeLike;
							const firstTextComp = container.children.find((c) => isSettableText(c));
							const firstLine = (getComponentText(firstTextComp) ?? "").split("\n", 1)[0];
							const hintLine =
								firstLine && firstLine.includes("earlier calls")
									? restyleEarlierCallsHint(firstLine, themeLike)
									: undefined;
							const lastChild = container.children[container.children.length - 1];
							const timerComp = isTimerTextComponent(lastChild) ? lastChild : undefined;

							const cwd =
								context && typeof (context as { cwd?: unknown }).cwd === "string"
									? (context as { cwd: string }).cwd
									: undefined;

							const expanded = Boolean(options?.expanded);
							const hl = getHighlighter();
							const nextChildren: unknown[] = [];
							if (calls.length > 0) {
								let extractedCalls = renderState?.extractedCalls;
								if (!extractedCalls) {
									const rawCode = (context as { args?: { code?: unknown } } | undefined)?.args?.code;
									if (typeof rawCode === "string") {
										extractedCalls = extractCallsFromCode(rawCode);
										if (renderState) {
											renderState.code = rawCode;
											renderState.extractedCalls = extractedCalls;
										}
									}
								}
								nextChildren.push(new Spacer(1));
								nextChildren.push(
									new CodemodeCallsComponent((width) =>
										formatCodemodeCalls(calls, expanded, themeLike, hl, {
											extractedCalls,
											hintLine,
											cwd,
											width,
										}),
									),
								);
							}

							if (!options?.isPartial) {
								const rawOut = extractCodemodeOutputText(result);
								const imageCount = countCodemodeResultImages(result);
								const codeSource =
									renderState?.code ??
									(typeof (context as { args?: { code?: unknown } } | undefined)?.args?.code === "string"
										? ((context as { args: { code: string } }).args.code)
										: "");
								const preferTypeScript =
									Boolean(codeSource) && extractDiscoveryCallsFromCode(codeSource).length > 0;
								if (Boolean(context?.isError)) {
									if (rawOut) {
										nextChildren.push(new Spacer(1));
										nextChildren.push(
											new Text(colorizeCodemodeError(rawOut, themeLike), 0, 0),
										);
									}
								} else if (rawOut) {
									const previewCheck = formatCodemodeOutputPreview(rawOut, expanded, themeLike, hl, {
										cwd,
										preferTypeScript,
									});
									if (previewCheck) {
										nextChildren.push(new Spacer(1));
										nextChildren.push(
											new CodemodeCallsComponent((width) =>
												formatCodemodeOutputPreview(rawOut, expanded, themeLike, hl, {
													cwd,
													width,
													preferTypeScript,
												}),
											),
										);
									}
								}
								if (imageCount > 0) {
									nextChildren.push(new Spacer(1));
									nextChildren.push(
										new Text(
											`  ${fg(themeLike, "accent", "toolTitle", "🖼")} ${fg(themeLike, "muted", "toolOutput", `${imageCount} image${imageCount === 1 ? "" : "s"}`)}`,
											0,
											0,
										),
									);
								}
								if (fullOutputPath) {
									nextChildren.push(
										new Text(
											`  ${fg(themeLike, "dim", "muted", "Full output: ")}${formatStyledPath(fullOutputPath, themeLike, cwd)}`,
											0,
											0,
										),
									);
								}
							}

							if (timerComp) {
								nextChildren.push(new Spacer(1));
								nextChildren.push(timerComp);
							}

							container.children.splice(0, container.children.length, ...nextChildren);
							(comp as { invalidate?: () => void }).invalidate?.();
						} catch {
							// Never break Pi's built-in result rendering.
						}
						return comp;
					}
				: undefined,
		};
	};
	return Object.assign(resolve, {
		clearRefreshes() {
			for (const timer of pendingRefreshes) clearTimeout(timer);
			pendingRefreshes.clear();
		},
	});
}
