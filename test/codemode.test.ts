import { homedir } from "node:os";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Container, Spacer, Text, type Component } from "@earendil-works/pi-tui";
import {
	colorizeCodemodeError,
	createCodemodeToolRendererResolver,
	extractCallsFromCode,
	extractDiscoveryCallsFromCode,
	formatCodemodeCalls,
	formatCodemodeHeader,
	formatCodemodeOutputPreview,
	formatSingleNestedCallBody,
	isRedundantNestedToolSummary,
	middleTruncatePath,
	parseCallArgsLenient,
	parseCodemodeHeaderOptions,
	shortenDisplayPath,
	shortenShellCommandPaths,
	unwrapCodemodeOutputText,
} from "../src/render/codemode.ts";
import { createShellToolRendererResolver } from "../src/render/shell.ts";
import { state } from "../src/state.ts";
import type { ThemeLike } from "../src/style.ts";

function taggedTheme(): ThemeLike {
	return {
		name: "tagged",
		fg: (color, text) => `<${color}>${text}</${color}>`,
		bold: (t) => `<b>${t}</b>`,
		italic: (t) => `<i>${t}</i>`,
		underline: (t) => `<u>${t}</u>`,
		strikethrough: (t) => `<s>${t}</s>`,
		getFgAnsi: (color) => `<open:${color}>`,
		getBgAnsi: (color) => `<bg:${color}>`,
	};
}

class FakeVisualPreview {
	options: { text: string };
	constructor(text: string) {
		this.options = { text };
	}
	render(): string[] {
		return this.options.text.split("\n");
	}
	invalidate(): void {}
}

test("extractCallsFromCode and parseCallArgsLenient recover toolSummary and full command past 200-char truncation", () => {
	const theme = taggedTheme();
	const hl = (code: string, lang?: string) => [`<hl:${lang}>${code}</hl:${lang}>`];

	// Exact regression from screenshot: JSON.stringify(args) > 200 chars cuts off toolSummary in details.calls
	const code = [
		'// @options: {"max_output_tokens": 10000, "timeout_ms": 60000}',
		"const [rgState, readmeTools] = await Promise.allSettled([",
		'  tools.bash({ command: \'rg -n "state\\\\.shell|createShellToolRendererResolver|registerToolRenderer" /Users/rongmauhong/.pi/agent/git/github.com/teededung/pi-better-render/\', toolSummary: "Search state.shell and resolver refs" }),',
		"  tools.mcp__fsearch__multi_grep({ path: '/repo/src', patterns: ['foo', 'bar'], constraints: '*.ts', toolSummary: 'Find foo or bar' }),",
		"  tools.read({ path: `${homedir()}/project/src/index.ts`, offset: 15, limit: 25 }),",
		"]);",
		"return { rgState, readmeTools };",
	].join("\n");

	assert.deepEqual(parseCodemodeHeaderOptions(code), ["timeout 60.0s", "max 10k tok"]);
	const extracted = extractCallsFromCode(code);

	// Regression guard: stray ')' or ']' inside a malformed object literal must never hang.
	const malformed = extractCallsFromCode(
		'tools.read({ path: "a.ts", toolSummary: "x" ) + tools.bash({ command: "ls", x: y ] })',
	);
	assert.equal(malformed.length, 2);
	assert.equal(malformed[0]?.args.path, "a.ts");
	assert.equal(malformed[1]?.args.command, "ls");
	assert.equal(extracted.length, 3);
	assert.equal(extracted[0]?.tool, "bash");
	assert.equal(extracted[0]?.args.toolSummary, "Search state.shell and resolver refs");
	assert.equal(extracted[1]?.tool, "mcp__fsearch__multi_grep");
	assert.deepEqual(extracted[1]?.args.patterns, ["foo", "bar"]);

	// Simulate Pi's execute.js truncating call.args at 200 chars right in the middle of toolSummary
	const fullJson = JSON.stringify(extracted[0]!.args);
	assert.ok(fullJson.length > 200);
	const clippedArgs = `${fullJson.slice(0, 197)}...`;
	const lenient = parseCallArgsLenient(clippedArgs);
	assert.ok(lenient.truncatedKeys.has("toolSummary"));

	const home = homedir();
	const rendered = formatCodemodeCalls(
		[
			{ name: "bash", args: clippedArgs, status: "ok", durationMs: 13 },
			{
				name: "mcp__fsearch__multi_grep",
				args: JSON.stringify({ path: "/repo/src", patterns: ["foo", "bar"], constraints: "*.ts" }),
				status: "ok",
				durationMs: 5,
			},
			{
				name: "read",
				args: JSON.stringify({ path: `${home}/project/src/index.ts`, offset: 15, limit: 25 }),
				status: "ok",
				durationMs: 2,
			},
		],
		false,
		theme,
		hl,
		{ extractedCalls: extracted },
	);

	assert.match(rendered, /<i><thinkingText>Search state\.shell and resolver refs<\/thinkingText><\/i>/);
	assert.match(rendered, /<b><success>✓<\/success><\/b> <b><accent>\$<\/accent><\/b> .*<hl:bash>rg -n "state\\\.shell/);
	assert.match(rendered, /<dim>13ms<\/dim>/);
	assert.match(rendered, /<i><thinkingText>Find foo or bar<\/thinkingText><\/i>/);
	assert.match(
		rendered,
		/<b><toolTitle>fsearch\/multi_grep<\/toolTitle><\/b> <accent>"foo \| bar"<\/accent> <warning>\*\.ts<\/warning><muted> in <\/muted>.*\/repo\/src/,
	);
	assert.match(
		rendered,
		/<b><toolTitle>read<\/toolTitle><\/b> .*~\/project\/src\/index\.ts.*<warning>:15-39<\/warning>  <dim>2ms<\/dim>/,
	);
	// Never leak raw JSON `{"command":` or `toolSummary` key into rendered lines
	assert.doesNotMatch(rendered, /\{"command":/);
	assert.doesNotMatch(rendered, /toolSummary/);
});

test("stale codemode shutdown leaves replacement refreshes running", (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
	function runtime() {
		const resolver = createCodemodeToolRendererResolver(() => () => undefined);
		const renderer = resolver("codemode", () => ({
			renderCall() {
				const container = new Container();
				container.addChild(new Text("codemode", 0, 0));
				return container;
			},
		}))!;
		const invalidate = t.mock.fn();
		const row = renderer.renderCall!({ code: "a" }, taggedTheme(), {
			state: {}, argsComplete: false, isPartial: true, invalidate,
		});
		row.render(200);
		return { row, invalidate, shutdown: resolver.clearRefreshes };
	}
	const old = runtime();
	const replacement = runtime();
	old.shutdown();
	t.mock.timers.tick(10_000);
	assert.equal(old.invalidate.mock.callCount(), 0);
	assert.equal(replacement.invalidate.mock.callCount(), 1);
	replacement.row.render(200);
	t.mock.timers.tick(1000);
	assert.equal(replacement.invalidate.mock.callCount(), 2);
	replacement.shutdown();
});

test("collapsed codemode tracks streaming input, idle time and cleanup", (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
	const theme = { ...taggedTheme(), fg: (_: string, text: string) => text, bold: (text: string) => text };
	const resolver = createCodemodeToolRendererResolver(() => () => undefined);
	const renderer = resolver("codemode", () => ({
		renderCall({ code }) {
			const container = new Container();
			container.addChild(new Text("codemode", 0, 0));
			container.addChild(new Text(code, 0, 0));
			return container;
		},
	}))!;
	let refreshes = 0;
	const context = {
		state: {}, argsComplete: false, executionStarted: false, isPartial: true,
		expanded: false, isError: false, invalidate: () => refreshes++,
	};
	const draw = (code: string, width = 80) => renderer.renderCall!({ code }, theme, context).render(width).join("\n");
	assert.match(draw("a"), /Writing · 1 char · 1 line$/);
	assert.match(draw("abc🔥\nd"), /Writing · 6 chars · 2 lines$/);
	t.mock.timers.tick(9999);
	assert.equal(refreshes, 0);
	assert.doesNotMatch(draw("abc🔥\nd"), /idle/);
	t.mock.timers.tick(1);
	assert.equal(refreshes, 1);
	assert.match(draw("abc🔥\nd"), /10s idle$/);
	t.mock.timers.tick(1000);
	assert.equal(refreshes, 2);
	assert.match(draw("abc🔥\nd", 42), /^.*6c · 11s idle$/);
	assert.match(draw("abc🔥\ne"), /6 chars · 2 lines$/);
	context.expanded = true;
	assert.match(draw("const x = 1;"), /const x/);
	context.expanded = false;
	for (const flag of ["argsComplete", "executionStarted", "isError"] as const) {
		assert.match(draw("tools.read({})"), /Writing/);
		context[flag] = true;
		assert.doesNotMatch(draw("tools.read({})"), /Writing/);
		context[flag] = false;
		t.mock.timers.tick(11000);
		assert.equal(refreshes, 2);
	}
	draw("pending");
	resolver.clearRefreshes();
	t.mock.timers.tick(11000);
	assert.equal(refreshes, 2);
});

test("createCodemodeToolRendererResolver hides JS source and tuiText output while framing single-style nested calls", () => {
	const theme = taggedTheme();
	const resolver = createCodemodeToolRendererResolver(() => (code, lang) => [
		`<hl:${lang}>${code}</hl:${lang}>`,
	]);

	class FakeAgyShell extends Container {
		summaryText = new Text("<i><thinkingText>Check pi-tui Text class and src/index.ts lines</thinkingText></i>", 0, 0);
		inner = new Container();
		hasSummary = true;
		constructor() {
			super();
			this.addChild(this.summaryText);
			this.addChild(this.inner);
		}
	}
	class FakeSharedCarrier implements Component {
		inner = new Container();
		invalidateCalled = 0;
		get children() {
			return this.inner.children;
		}
		addChild(c: any) {
			this.inner.addChild(c);
		}
		render(w: number) {
			return this.inner.render(w);
		}
		invalidate() {
			this.invalidateCalled++;
			this.inner.invalidate();
		}
	}

	const renderer = resolver("codemode", () => ({
		renderShell: "self",
		renderCall(args, _t, context) {
			const shell = new FakeAgyShell();
			shell.inner.addChild(new Text("codemode", 0, 0));
			const code = (args as { code: string }).code;
			shell.inner.addChild(
				context.expanded ? new Text(code, 0, 0) : (new FakeVisualPreview(code) as any),
			);
			return shell;
		},
		renderResult(result, options) {
			const carrier = new FakeSharedCarrier();
			carrier.addChild(new Spacer(1));
			carrier.addChild(new Text('✓ bash {"command":"ls"} 4ms', 0, 0));
			carrier.addChild(new Spacer(1));
			const txt = result.content[1]?.type === "text" ? result.content[1].text : "";
			carrier.addChild(
				options.expanded ? new Text(txt, 0, 0) : (new FakeVisualPreview(txt) as any),
			);
			carrier.addChild(new Text("Full output: /tmp/pi-codemode.txt", 0, 0));
			carrier.addChild(new Spacer(1));
			carrier.addChild(new Text("<muted>Took 0.1s</muted>", 0, 0));
			return carrier;
		},
	}))!;

	const sharedState: Record<PropertyKey, unknown> = {};
	const scriptSource = [
		"const [tuiText, idx1] = await Promise.allSettled([",
		'  tools.bash({ command: "rg -n Text src/", toolSummary: "Inspect Text references" }),',
		'  tools.read({ path: "/repo/src/index.ts", offset: 15, limit: 25, toolSummary: "Read index.ts imports" }),',
		"]);",
		"return { tuiText, idx1 };",
	].join("\n");

	// 1. Call card keeps outer pi-agy toolSummary + codemode frame header, and HIDES raw JS code!
	const callComp = renderer.renderCall!(
		{ code: scriptSource, toolSummary: "Check pi-tui Text class and src/index.ts lines" },
		theme,
		{ expanded: false, state: sharedState },
	) as FakeAgyShell;
	const callLines = callComp.render(200).map((l) => l.trimEnd());
	assert.equal(callLines[0], "<i><thinkingText>Check pi-tui Text class and src/index.ts lines</thinkingText></i>");
	assert.match(callLines[1]!, /⚡.*<b><toolTitle>codemode<\/toolTitle><\/b>.*<syntaxNumber>2<\/syntaxNumber><muted> calls<\/muted>/);
	assert.equal(callLines.length, 2);
	assert.ok(!callLines.some((l) => l.includes("Promise.allSettled")));

	// 2. Result card renders nested calls like single tool calls and HIDES {"tuiText": ...} + Full output notice!
	for (const expanded of [false, true]) {
		const resComp = renderer.renderResult!(
			{
				content: [
					{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
					{ type: "text", text: '{"tuiText":"very noisy internal json blob","idx1":"more noise"}' },
				],
				details: {
					calls: [
						{ name: "bash", args: '{"command":"rg -n Text src/"}', status: "ok", durationMs: 11 },
						{ name: "read", args: '{"path":"/repo/src/index.ts","offset":15,"limit":25}', status: "ok", durationMs: 2 },
					],
					fullOutputPath: "/tmp/pi-codemode.txt",
				},
			},
			{ expanded, isPartial: false },
			theme,
			{ isError: false, state: sharedState },
		) as FakeSharedCarrier;

		const resText = resComp.render(200).map((l) => l.trimEnd()).join("\n");
		assert.match(resText, /<i><thinkingText>Inspect Text references<\/thinkingText><\/i>/);
		assert.match(resText, /<hl:bash>rg -n Text src\/<\/hl:bash>/);
		assert.match(resText, /<i><thinkingText>Read index\.ts imports<\/thinkingText><\/i>/);
		assert.match(resText, /<b><toolTitle>read<\/toolTitle><\/b> .*\/repo\/src\/index\.ts.*<warning>:15-39<\/warning>/);
		assert.match(resText, /Took 0\.1s/);
		assert.doesNotMatch(resText, /tuiText/);
		assert.match(resText, /Full output:.*\/tmp\/pi-codemode\.txt/);
	}

	// 3. Script crash (isError: true) STILL surfaces Script error diagnostics cleanly
	const errComp = renderer.renderResult!(
		{
			content: [
				{ type: "text", text: "Script failed\nWall time 0.0 seconds\nOutput:\n" },
				{ type: "text", text: "Script error: ReferenceError: foo is not defined\n    at main.js:2:5" },
			],
			details: { calls: [] },
		},
		{ expanded: false, isPartial: false },
		theme,
		{ isError: true, state: sharedState },
	) as FakeSharedCarrier;
	const errText = errComp.render(200).map((l) => l.trimEnd()).join("\n");
	assert.match(errText, /<b><error>Script error:<\/error><\/b><error> ReferenceError: foo is not defined<\/error>/);
	assert.match(colorizeCodemodeError("Script error: Boom", theme), /Script error:/);
});

test("standalone codemode and bash fallback to inline args.toolSummary and respect state.shell toggle", () => {
	const theme = taggedTheme();
	const codemodeResolver = createCodemodeToolRendererResolver(() => () => undefined);
	const standalone = codemodeResolver("codemode", () => ({
		renderCall(args) {
			const c = new Container();
			c.addChild(new Text("codemode", 0, 0));
			c.addChild(new Text((args as { code: string }).code, 0, 0));
			return c;
		},
	}))!;

	const standaloneLines = (
		standalone.renderCall!(
			{ code: 'await tools.bash({ command: "pwd" });', toolSummary: "Check working directory" },
			theme,
			{ expanded: false, state: {} },
		) as Container
	)
		.render(200)
		.map((l) => l.trimEnd());
	assert.equal(standaloneLines[0], "<i><thinkingText>Check working directory</thinkingText></i>");
	assert.equal(standaloneLines[1], "");
	assert.match(standaloneLines[2]!, /⚡.*codemode.*1<\/syntaxNumber><muted> call<\/muted>/);
	assert.ok(!standaloneLines.some((l) => l.includes("tools.bash")));

	const invalidHeader = formatCodemodeHeader(null, theme);
	assert.match(invalidHeader, /<error>\[invalid arg\]<\/error>/);

	const shellResolver = createShellToolRendererResolver(() => (code, lang) => [
		`<hl:${lang}>${code}</hl:${lang}>`,
	]);
	const bashRenderer = shellResolver("bash", () => ({
		renderCall(args) {
			return new Text(`$ ${(args as { command: string }).command}`, 0, 0);
		},
	}))!;
	const bashLines = (
		bashRenderer.renderCall!(
			{ command: "git status -s", toolSummary: "Check git status" },
			theme,
			{},
		) as Text
	)
		.render(200)
		.map((l) => l.trimEnd());
	assert.equal(bashLines[0], "<i><thinkingText>Check git status</thinkingText></i>");
	assert.match(bashLines[2]!, /<hl:bash>git status -s<\/hl:bash>/);

	state.shell = false;
	try {
		const plain = (
			standalone.renderCall!(
				{ code: "return 1;", toolSummary: "Plain" },
				theme,
				{ expanded: true, state: {} },
			) as Container
		)
			.render(200)
			.map((l) => l.trimEnd());
		assert.equal(plain[0], "codemode");
		assert.equal(plain[1], "return 1;");
	} finally {
		state.shell = true;
	}
});

test("shortenDisplayPath prefers cwd-relative paths, falls back to ~, and keeps long edit paths inline on one row", () => {
	const home = homedir();
	const cwd = `${home}/Documents/Repo/ragnarok`;
	const insideAbs = `${cwd}/worktrees/lani-shield/next-ma/client-runtime/src/windows/runtime_login_send_hook.cpp`;
	const insideTilde = `~/Documents/Repo/ragnarok/worktrees/lani-shield/next-ma/client-runtime/src/windows/runtime_fps_overlay.hpp`;
	const outsideAbs = `${home}/OtherRepo/deep/folder/file.ts`;

	assert.equal(
		shortenDisplayPath(insideAbs, cwd),
		"worktrees/lani-shield/next-ma/client-runtime/src/windows/runtime_login_send_hook.cpp",
	);
	assert.equal(
		shortenDisplayPath(insideTilde, cwd),
		"worktrees/lani-shield/next-ma/client-runtime/src/windows/runtime_fps_overlay.hpp",
	);
	assert.equal(shortenDisplayPath(outsideAbs, cwd), "~/OtherRepo/deep/folder/file.ts");
	assert.equal(
		middleTruncatePath(
			"worktrees/lani-shield/next-ma/client-runtime/src/windows/runtime_login_send_hook.cpp",
			60,
		),
		"worktrees/…/src/windows/runtime_login_send_hook.cpp",
	);

	// Real ANSI-only theme so Text.render(width) measures exact terminal columns.
	const ansiTheme: ThemeLike = {
		name: "ansi",
		fg: (_c, t) => t,
		bold: (t) => t,
		italic: (t) => t,
		underline: (t) => t,
		strikethrough: (t) => t,
		getFgAnsi: () => "",
		getBgAnsi: () => "",
	};
	const resolver = createCodemodeToolRendererResolver(() => () => undefined);
	const renderer = resolver("codemode", () => ({
		renderResult() {
			const c = new Container();
			c.addChild(new Text("placeholder", 0, 0));
			return c;
		},
	}))!;

	const comp = renderer.renderResult!(
		{
			content: [{ type: "text", text: "ok" }],
			details: {
				calls: [
					{
						name: "edit",
						args: JSON.stringify({
							path: insideAbs,
							toolSummary: "Wire live !vsync command variants",
						}),
						status: "ok",
						durationMs: 13,
					},
					{
						name: "edit",
						args: JSON.stringify({
							path: `${cwd}/worktrees/lani-shield/next-ma/tests/fps_overlay_policy_test.cpp`,
							toolSummary: "Add unit tests",
						}),
						status: "ok",
						durationMs: 13,
					},
				],
			},
		},
		{ expanded: false, isPartial: false },
		ansiTheme,
		{ isError: false, state: {}, cwd },
	) as Container;

	// Even on an 80-column narrow terminal, every `✓ edit <path>  13ms` stays on ONE line!
	const lines = comp
		.render(80)
		.map((l) => l.replace(/\x1b\]8;;[^\x07]*\x07/g, "").trimEnd())
		.filter((l) => l.length > 0);
	const editLines = lines.filter((l) => l.startsWith("✓ edit "));
	assert.equal(editLines.length, 2);
	for (const line of editLines) {
		assert.ok(line.length <= 80, `expected single line <= 80 cols, got ${line.length}: ${line}`);
		assert.match(line, /^✓ edit \S+  13ms$/);
	}
	assert.match(editLines[0]!, /runtime_login_send_hook\.cpp/);
	assert.match(editLines[1]!, /fps_overlay_policy_test\.cpp/);
});

test("shortenShellCommandPaths shortens cwd and $HOME paths in codemode bash/ls calls without touching sibling prefixes or URLs", () => {
	const home = homedir();
	const cwd = `${home}/Documents/Repo/ragnarok`;

	assert.equal(
		shortenShellCommandPaths(`ls -1 ${cwd}/lani-server/sql-files/`, cwd),
		"ls -1 lani-server/sql-files/",
	);
	assert.equal(
		shortenShellCommandPaths(
			`rg -n "instance|unique_id" ${cwd}/lani-server/npc/custom/achievement_tracking.txt 2>&1 | head -n 40`,
			cwd,
		),
		`rg -n "instance|unique_id" lani-server/npc/custom/achievement_tracking.txt 2>&1 | head -n 40`,
	);
	assert.equal(
		shortenShellCommandPaths(`cd ${cwd} && cat "${cwd}/my dir/a.txt"`, cwd),
		`cd . && cat "my dir/a.txt"`,
	);
	assert.equal(
		shortenShellCommandPaths(`ls -1 ~/Documents/Repo/ragnarok/lani-server/sql-files/`, cwd),
		"ls -1 lani-server/sql-files/",
	);
	assert.equal(
		shortenShellCommandPaths(`cat ${home}/.pi/agent/settings.json`, cwd),
		"cat ~/.pi/agent/settings.json",
	);
	assert.equal(
		shortenShellCommandPaths(`rg -n foo ${cwd}-backup/file.txt`, cwd),
		"rg -n foo ~/Documents/Repo/ragnarok-backup/file.txt",
	);
	assert.equal(
		shortenShellCommandPaths(`curl https://example.com${home}/file.txt`, cwd),
		`curl https://example.com${home}/file.txt`,
	);
	assert.equal(
		shortenShellCommandPaths(`ls -1 ${home}/Documents/Repo/ragnarok/lani-server/sql-files/`),
		"ls -1 ~/Documents/Repo/ragnarok/lani-server/sql-files/",
	);

	// End-to-end codemode bash + ls rendering keeps shortened command + duration inline on 1 row
	const ansiTheme: ThemeLike = {
		name: "ansi",
		fg: (_c, t) => t,
		bold: (t) => t,
		italic: (t) => t,
		underline: (t) => t,
		strikethrough: (t) => t,
		getFgAnsi: () => "",
		getBgAnsi: () => "",
	};
	const resolver = createCodemodeToolRendererResolver(() => () => undefined);
	const renderer = resolver("codemode", () => ({
		renderResult() {
			const c = new Container();
			c.addChild(new Text("placeholder", 0, 0));
			return c;
		},
	}))!;

	const comp = renderer.renderResult!(
		{
			content: [{ type: "text", text: "ok" }],
			details: {
				calls: [
					{
						name: "bash",
						args: JSON.stringify({
							command: `rg -n "instance|unique_id" ${cwd}/lani-server/npc/custom/achievement_tracking.txt 2>&1 | head -n 40`,
							toolSummary: "Check achievement_tracking.txt",
						}),
						status: "ok",
						durationMs: 9,
					},
					{
						name: "ls",
						args: JSON.stringify({ path: `${cwd}/lani-server/sql-files` }),
						status: "ok",
						durationMs: 2,
					},
				],
			},
		},
		{ expanded: false, isPartial: false },
		ansiTheme,
		{ isError: false, state: {}, cwd },
	) as Container;

	const lines = comp
		.render(100)
		.map((l) => l.replace(/\x1b\]8;;[^\x07]*\x07/g, "").trimEnd())
		.filter((l) => l.length > 0);
	const bashLine = lines.find((l) => l.startsWith("✓ $ "));
	const lsLine = lines.find((l) => l.startsWith("✓ ls "));
	assert.ok(bashLine, `expected bash line in ${JSON.stringify(lines)}`);
	assert.ok(lsLine, `expected ls line in ${JSON.stringify(lines)}`);
	assert.ok(!bashLine!.includes(home), `expected home path shortened in ${bashLine}`);
	assert.ok(bashLine!.length <= 100, `expected <= 100 cols, got ${bashLine!.length}: ${bashLine}`);
	assert.match(bashLine!, /lani-server\/npc\/custom\/achievement_tracking\.txt.*  9ms$/);
	assert.equal(lsLine, "✓ ls lani-server/sql-files  2ms");
});

test("extractCallsFromCode resolves const string bindings in template literals and recovers 200-char truncated args (screenshot regression)", () => {
	const home = homedir();
	const cwd = `${home}/Documents/Repo/ragnarok`;
	const web = `${cwd}/lani-web`;
	const code = [
		`const web = '${web}';`,
		"const results = await Promise.allSettled([",
		"  tools.bash({",
		"    command: `find '${web}/src/routes/(player-dashboard)' -maxdepth 3 | sort`,",
		"    toolSummary: 'List player dashboard routes and components',",
		"  }),",
		"  tools.bash({",
		"    command: `find '${web}/src/routes/(dashboard)/admin/accounts/[accountId]/char/[charId]' -maxdepth 2 | sort`,",
		"    toolSummary: 'Inspect admin character detail tabs/components',",
		"  }),",
		"  tools.bash({",
		"    command: `find '${web}/src/routes/(dashboard)/admin/rate-schedule' '${web}/src/routes/(dashboard)/admin/reward-campaigns' '${web}/src/routes/(dashboard)/admin/economy' -maxdepth 2 | sort`,",
		"    toolSummary: 'Inspect rate-schedule, reward-campaigns, and economy routes',",
		"  }),",
		"  tools.read({",
		"    path: `${web}/src/routes/(player-dashboard)/dashboard/+layout.svelte`,",
		"    offset: 1,",
		"    limit: 100,",
		"    toolSummary: 'Check player dashboard nav items',",
		"  }),",
		"]);",
	].join("\n");

	const calls = [
		{
			name: "bash",
			args: `{"command":"find '${web}/src/routes/(player-dashboard)' -maxdepth 3 | sort","toolSummary":"List player dashboard routes and components"}`,
			status: "ok" as const,
			durationMs: 14,
		},
		{
			name: "bash",
			args: `{"command":"find '${web}/src/routes/(dashboard)/admin/accounts/[accountId]/char/[charId]' -maxdepth 2 | sort","toolSummary":"Inspect admin character det...`,
			status: "ok" as const,
			durationMs: 10,
		},
		{
			name: "bash",
			args: `{"command":"find '${web}/src/routes/(dashboard)/admin/rate-schedule' '${web}/src/routes/(dashboard)/admin/r...`,
			status: "ok" as const,
			durationMs: 9,
		},
		{
			name: "read",
			args: `{"path":"${web}/src/routes/(player-dashboard)/dashboard/+layout.svelte","offset":1,"limit":100,"toolSummary":"Check player dashboard nav items"}`,
			status: "ok" as const,
			durationMs: 6,
		},
	];

	const ansiTheme: ThemeLike = {
		name: "ansi",
		fg: (_c, t) => t,
		bold: (t) => t,
		italic: (t) => t,
		underline: (t) => t,
		strikethrough: (t) => t,
		getFgAnsi: () => "",
		getBgAnsi: () => "",
	};
	const resolver = createCodemodeToolRendererResolver(() => () => undefined);
	const renderer = resolver("codemode", () => ({
		renderResult() {
			const c = new Container();
			c.addChild(new Text("placeholder", 0, 0));
			return c;
		},
	}))!;

	// Even with empty state (no prior renderCall, e.g. after /reload), renderResult extracts from context.args.code!
	const comp = renderer.renderResult!(
		{ content: [{ type: "text", text: "ok" }], details: { calls } },
		{ expanded: true, isPartial: false },
		ansiTheme,
		{ isError: false, state: {}, cwd, args: { code } },
	) as Container;

	const rendered = comp.render(220).map((l) => l.trimEnd()).join("\n");
	assert.match(rendered, /Inspect admin character detail tabs\/components/);
	assert.match(rendered, /Inspect rate-schedule, reward-campaigns, and economy routes/);
	assert.match(rendered, /lani-web\/src\/routes\/\(dashboard\)\/admin\/reward-campaigns/);
	assert.match(rendered, /lani-web\/src\/routes\/\(dashboard\)\/admin\/economy/);
	assert.ok(!rendered.includes("admin/r  9ms"), "must not leave truncated admin/r stub without recovery");

	// Dynamic unresolved `${...}` expression still recovers toolSummary and marks unrecovered truncated command with `…`
	const dynamicCode = `for (const d of dirs) await tools.bash({ command: \`find '\${d}' -type f\`, toolSummary: 'List dynamic dir' });`;
	const dynamicOut = formatCodemodeCalls(
		[{ name: "bash", args: `{"command":"find '/some/very/long/dynamic/path/trunc...`, status: "ok", durationMs: 5 }],
		true,
		ansiTheme,
		undefined,
		{ extractedCalls: extractCallsFromCode(dynamicCode), cwd },
	);
	assert.match(dynamicOut, /List dynamic dir/);
	assert.match(dynamicOut, /\/some\/very\/long\/dynamic\/path\/trunc…/);
});

test("codemode trims leading blank lines on python heredoc commands and renders Option 1 unwrapped output preview", () => {
	const home = homedir();
	const cwd = `${home}/Documents/Repo/ragnarok`;
	const code = [
		"const results = await Promise.allSettled([",
		"  tools.bash({",
		'    toolSummary: "Print campaigns 1-4 and check all custom/import NoTrade items",',
		"    command: String.raw`",
		"python3 - <<'PY'",
		"import json",
		`with open("${home}/.gemini/antigravity-cli/brain/output.txt") as f:`,
		"    raw = f.read()",
		"print(raw[:100])",
		"PY",
		"`",
		"  })",
		"]);",
		"return results.map((r, i) => ({ i, status: r.status, value: r.value }));",
	].join("\n");

	const ansiTheme: ThemeLike = {
		name: "ansi",
		fg: (_c, t) => t,
		bold: (t) => t,
		italic: (t) => t,
		underline: (t) => t,
		strikethrough: (t) => t,
		getFgAnsi: () => "",
		getBgAnsi: () => "",
	};
	const resolver = createCodemodeToolRendererResolver(() => () => undefined);
	const renderer = resolver("codemode", () => ({
		renderResult() {
			const c = new Container();
			c.addChild(new Text("placeholder", 0, 0));
			return c;
		},
	}))!;

	const jsonReturn = JSON.stringify([
		{
			i: 0,
			status: "fulfilled",
			value: {
				output: [
					"COMEBACK999, COMEBACK-YW4BWZ ... (+112 more)",
					"  Desc: Quà comeback job 3",
					"  - x10 [12263] Field Manual [NoTrade]",
					"  - x15 [23012] Small Mana Potion [NoTrade]",
					"  - x30 [23636] Guyak Pudding [NoTrade]",
					"  - x1 [50008] Vé VIP 7 ngày [NoTrade]",
				].join("\n"),
				truncated: false,
				exit_code: 0,
				wall_time_seconds: 0,
			},
		},
	]);

	const collapsedComp = renderer.renderResult!(
		{
			content: [
				{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
				{ type: "text", text: jsonReturn },
			],
			details: {
				calls: [
					{
						name: "bash",
						args: `{"toolSummary":"Print campaigns 1-4 and check all custom/import NoTrade items","command":"\\npython3 - <<'PY'\\nimport json...`,
						status: "ok",
						durationMs: 25,
					},
				],
			},
		},
		{ expanded: false, isPartial: false },
		ansiTheme,
		{ isError: false, state: {}, cwd, args: { code } },
	) as Container;

	const collapsedLines = collapsedComp.render(120).map((l) => l.trimEnd());
	const collapsedText = collapsedLines.join("\n");
	// `python3 - <<'PY'` sits right on the `$` line (no lonely `✓ $` line!)
	assert.ok(collapsedLines.some((l) => l === "✓ $ python3 - <<'PY'"), `expected inline python3 heredoc header in ${JSON.stringify(collapsedLines)}`);
	assert.match(collapsedText, /with open\("~\/\.gemini\/antigravity-cli\/brain\/output\.txt"\) as f:/);
	// Option 1 `--- output ---` unwraps JSON and shows 4 lines + (+2 lines, ctrl+o to expand)
	assert.match(collapsedText, /--- output ---/);
	assert.match(collapsedText, /COMEBACK999, COMEBACK-YW4BWZ/);
	assert.match(collapsedText, /Small Mana Potion \[NoTrade\]/);
	assert.doesNotMatch(collapsedText, /Vé VIP 7 ngày/);
	assert.match(collapsedText, /… \(\+2 lines, ctrl\+o to expand\)/);
	assert.doesNotMatch(collapsedText, /"status":"fulfilled"/);

	// Expanded reveals all lines
	const expandedComp = renderer.renderResult!(
		{
			content: [
				{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
				{ type: "text", text: jsonReturn },
			],
			details: { calls: [] },
		},
		{ expanded: true, isPartial: false },
		ansiTheme,
		{ isError: false, state: {}, cwd, args: { code } },
	) as Container;
	const expandedText = expandedComp.render(120).map((l) => l.trimEnd()).join("\n");
	assert.match(expandedText, /Vé VIP 7 ngày \[NoTrade\]/);

	// `==> text k/N <==` headers and empty JSON returns are cleaned properly
	assert.equal(unwrapCodemodeOutputText("==> text 1/2 <==\nPart A\n==> text 2/2 <==\nPart B"), "Part A\nPart B");
	assert.equal(formatCodemodeOutputPreview("null", false, ansiTheme), "");
	assert.equal(formatCodemodeOutputPreview("{}", false, ansiTheme), "");
});

test("Pi 1.9.0 codemode: matches case/punctuation-relaxed tools.* calls and surfaces api(...) lookups in header", () => {
	const plainTheme: ThemeLike = {
		name: "plain",
		fg: (_c, t) => t,
		bold: (t) => t,
		italic: (t) => t,
		underline: (t) => t,
		strikethrough: (t) => t,
		getFgAnsi: () => "",
		getBgAnsi: () => "",
	};

	// 1. Case & punctuation relaxed names in `args.code` (`tools.Bash`, `tools.MCP__Docs__search`)
	//    must still merge with Pi's canonical runtime call names (`bash`, `mcp__docs__search`)
	//    to recover `toolSummary` and full untruncated args.
	const relaxedCode = [
		`await tools.Bash({ command: "npm test -- --grep 'very long command recovered from source'", toolSummary: "Run full verification suite" });`,
		`await tools.MCP__Docs__search({ query: "codemode api lookup", toolSummary: "Search docs" });`,
	].join("\n");
	const extracted = extractCallsFromCode(relaxedCode);
	const rendered = formatCodemodeCalls(
		[
			{
				name: "bash",
				args: `{"command":"npm test -- --grep 'very long...`,
				status: "ok",
				durationMs: 42,
			},
			{
				name: "mcp__docs__search",
				args: `{"query":"codemode api lookup"}`,
				status: "ok",
				durationMs: 12,
			},
		],
		true,
		plainTheme,
		undefined,
		{ extractedCalls: extracted },
	);
	assert.match(rendered, /Run full verification suite/);
	assert.match(rendered, /very long command recovered from source/);
	assert.match(rendered, /Search docs/);
	assert.match(rendered, /docs\/search/);

	// Direct formatting of non-canonical tool names also works cleanly.
	assert.match(
		formatSingleNestedCallBody("Bash", { command: "echo hi" }, "", false, plainTheme),
		/^\$ echo hi$/,
	);
	assert.match(
		formatSingleNestedCallBody("MCP__Docs__search", { query: "api" }, "", false, plainTheme),
		/Docs\/search/,
	);

	// 2. `api(...)` discovery calls in Pi 1.9.0 scripts are extracted and shown in the codemode header,
	//    while member calls like `client.api(...)` are ignored.
	const apiCode = `// lookup\nconst ignored = client.api("nope");\nreturn await api("github", { query: "latest release" });`;
	assert.deepEqual(extractDiscoveryCallsFromCode(apiCode), [`api("github", "latest release")`]);
	assert.equal(
		formatCodemodeHeader(apiCode, plainTheme, 0),
		`⚡ codemode · api("github", "latest release")`,
	);

	const nsQueryCode = `return await api({ namespace: "mcp__linear", query: "open bugs" });`;
	assert.deepEqual(extractDiscoveryCallsFromCode(nsQueryCode), [`api(mcp__linear: "open bugs")`]);
	assert.equal(
		formatCodemodeHeader(nsQueryCode, plainTheme, 1),
		`⚡ codemode · 1 call · api(mcp__linear: "open bugs")`,
	);
});

test("codemode 5 enhancements: Full output link, TS api() + console highlight, header progress/errors, expanded JS source, and image/models formatting", () => {
	const theme = taggedTheme();
	const hl = (code: string, lang?: string) =>
		code.split("\n").map((line) => `<hl:${lang}>${line}</hl:${lang}>`);

	// 1. Header live progress (running) & error summary badge
	const batchCode = "await Promise.allSettled([tools.bash({ command: 'a' }), tools.bash({ command: 'b' })]);";
	assert.match(
		formatCodemodeHeader(batchCode, theme, 6, { done: 3, running: 3, errors: 0, isPartial: true }),
		/3\/6.*done/,
	);
	assert.match(
		formatCodemodeHeader(batchCode, theme, 6, { done: 6, running: 0, errors: 2, isPartial: false }),
		/6.*calls.*<error>2 err<\/error>/,
	);

	// 2. TypeScript syntax highlighting for api(...) output & clean --- console --- split
	const apiOut = [
		"declare function get_me(): Promise<{ login: string }>;",
		"<console_output>",
		"loaded 1 tool",
		"</console_output>",
	].join("\n");
	const formattedApi = formatCodemodeOutputPreview(apiOut, true, theme, hl, {
		preferTypeScript: true,
	});
	assert.match(formattedApi, /--- output ---/);
	assert.match(formattedApi, /<hl:typescript>declare function get_me\(\): Promise<\{ login: string \}>;<\/hl:typescript>/);
	assert.match(formattedApi, /--- console ---/);
	assert.match(formattedApi, /loaded 1 tool/);
	assert.doesNotMatch(formattedApi, /<console_output>/);

	// JSON output followed by <console_output> unwraps JSON cleanly AND renders --- console ---
	const jsonPlusConsole = '{"output":"all green"}\n<console_output>\nstep 1 ok\n</console_output>';
	const formattedJsonConsole = formatCodemodeOutputPreview(jsonPlusConsole, true, theme, hl);
	assert.match(formattedJsonConsole, /all green/);
	assert.match(formattedJsonConsole, /--- console ---/);
	assert.match(formattedJsonConsole, /step 1 ok/);
	assert.doesNotMatch(formattedJsonConsole, /<console_output>/);

	// 3. models.classify & models.generateImages nested call formatting
	const classifyLine = formatSingleNestedCallBody("models.classify", {}, "typesafe/jev-latest", false, theme);
	assert.match(classifyLine, /classify.*<accent>typesafe\/jev-latest<\/accent>/);
	const genImgLine = formatSingleNestedCallBody("models.generateImages", {}, "google/imagen-4", false, theme);
	assert.match(genImgLine, /generateImages.*<accent>google\/imagen-4<\/accent>/);

	// 4. Resolver: expanded renderCall shows highlighted JS source (hidden when collapsed),
	//    and renderResult surfaces clickable Full output path + image count badge + header progress sync.
	const resolver = createCodemodeToolRendererResolver(() => hl);
	const renderer = resolver("codemode", () => ({
		renderCall(args) {
			const c = new Container();
			c.addChild(new Text("codemode", 0, 0));
			c.addChild(new Text((args as { code: string }).code, 0, 0));
			return c;
		},
		renderResult() {
			const c = new Container();
			c.addChild(new Text("placeholder", 0, 0));
			return c;
		},
	}))!;

	const sharedState: Record<PropertyKey, unknown> = {};
	const jsCode = 'const res = await tools.bash({ command: "echo ok" });\nreturn res;';

	// Collapsed call hides JS source
	const collapsedCall = renderer.renderCall!({ code: jsCode }, theme, {
		expanded: false,
		state: sharedState,
	}) as Container;
	const collapsedCallText = collapsedCall.render(240).join("\n");
	assert.doesNotMatch(collapsedCallText, /const res = await/);

	// Expanded call (Ctrl+O) shows highlighted JS source under --- script ---
	const expandedCall = renderer.renderCall!({ code: jsCode }, theme, {
		expanded: true,
		state: sharedState,
	}) as Container;
	const expandedCallText = expandedCall.render(240).join("\n");
	assert.match(expandedCallText, /--- script ---/);
	assert.match(expandedCallText, /<hl:javascript>const res = await/);

	// Result with image block, fullOutputPath, and 1 error call updates header state & renders badges
	const resComp = renderer.renderResult!(
		{
			content: [
				{ type: "text", text: "Script completed\nWall time 0.4 seconds\nOutput:\n" },
				{ type: "text", text: "done" },
				{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
			],
			details: {
				calls: [
					{ name: "bash", args: '{"command":"echo ok"}', status: "error", durationMs: 10, error: "exit 1" },
				],
				fullOutputPath: "/tmp/pi-full-out.txt",
			},
		},
		{ expanded: false, isPartial: false },
		theme,
		{ isError: false, state: sharedState, args: { code: jsCode } },
	) as Container;
	const resText = resComp.render(240).join("\n");
	assert.match(resText, /1 image/);
	assert.match(resText, /Full output:.*\/tmp\/pi-full-out\.txt/);

	// Subsequent renderCall picks up error count from sharedState!
	const postErrCall = renderer.renderCall!({ code: jsCode }, theme, {
		expanded: false,
		state: sharedState,
	}) as Container;
	assert.match(postErrCall.render(240).join("\n"), /<error>1 err<\/error>/);
});

test("codemode expand hint and section labels visually separate from muted toolOutput", () => {
	const theme = taggedTheme();
	const hl = (code: string, lang?: string) =>
		code.split("\n").map((line) => `<hl:${lang}>${line}</hl:${lang}>`);

	// Output with > 4 collapsed lines: section headers use dim (not muted),
	// and expand hint uses dim italic framing with an accent ctrl+o keycap.
	const multiLine = [
		"line 1",
		"line 2",
		"line 3",
		"line 4",
		"line 5",
		"line 6",
		"<console_output>",
		"log 1",
		"</console_output>",
	].join("\n");
	const collapsed = formatCodemodeOutputPreview(multiLine, false, theme, hl);
	assert.match(collapsed, /<dim>--- output ---<\/dim>/);
	assert.match(collapsed, /<dim>--- console ---<\/dim>/);
	assert.match(
		collapsed,
		/<i><dim>… \(\+2 lines, <\/dim><\/i><accent>ctrl\+o<\/accent><i><dim> to expand\)<\/dim><\/i>/,
	);

	// Expanded call uses <dim>--- script ---</dim>; earlier calls & Full output label also separate from muted.
	const resolver = createCodemodeToolRendererResolver(() => hl);
	const renderer = resolver("codemode", () => ({
		renderCall(args) {
			const c = new Container();
			c.addChild(new Text("codemode", 0, 0));
			c.addChild(new Text((args as { code: string }).code, 0, 0));
			return c;
		},
		renderResult() {
			const c = new Container();
			c.addChild(new Text("... (3 earlier calls, alt+o to expand)\n✓ bash ok", 0, 0));
			return c;
		},
	}))!;

	const jsCode = 'await tools.bash({ command: "echo hi" });';
	const expandedCall = renderer.renderCall!({ code: jsCode }, theme, {
		expanded: true,
		state: {},
	}) as Container;
	assert.match(expandedCall.render(240).join("\n"), /<dim>--- script ---<\/dim>/);

	const calls = Array.from({ length: 11 }, (_, idx) => ({
		name: "bash",
		args: `{"command":"echo ${idx}"}`,
		status: "ok" as const,
		durationMs: 5,
	}));
	const resComp = renderer.renderResult!(
		{
			content: [
				{ type: "text", text: "Script completed\nWall time 0.2 seconds\nOutput:\n" },
				{ type: "text", text: "ok" },
			],
			details: {
				calls,
				fullOutputPath: "/tmp/pi-out.txt",
			},
		},
		{ expanded: false, isPartial: false },
		theme,
		{ isError: false, state: {}, args: { code: jsCode } },
	) as Container;
	const resText = resComp.render(240).join("\n");
	assert.match(
		resText,
		/<i><dim>… \(3 earlier calls, <\/dim><\/i><accent>alt\+o<\/accent><i><dim> to expand\)<\/dim><\/i>/,
	);
	assert.match(resText, /<dim>Full output: <\/dim>/);
});

test("isRedundantNestedToolSummary and formatCodemodeCalls hide path-echo summaries while preserving semantic captions", () => {
	const theme = taggedTheme();
	const home = homedir();
	const cwd = `${home}/Documents/Repo/ragnarok`;

	// Redundant path-echo summaries on path-centric tools
	assert.equal(
		isRedundantNestedToolSummary(
			"read",
			"Read lani-launcher-blood/platform/sys_os.c:1",
			{ path: "lani-launcher-blood/platform/sys_os.c", offset: 1, limit: 260 },
			cwd,
		),
		true,
	);
	assert.equal(
		isRedundantNestedToolSummary(
			"read",
			"Read client-runtime/src/compat/weather_system.cpp",
			{ path: `${cwd}/worktrees/lani-shield/next-ma/client-runtime/src/compat/weather_system.cpp` },
			cwd,
		),
		true,
	);
	assert.equal(
		isRedundantNestedToolSummary(
			"read",
			"Inspect `weather_system.hpp` (lines 1-120)",
			{ path: `${cwd}/worktrees/lani-shield/next-ma/include/weather_system.hpp` },
			cwd,
		),
		true,
	);
	assert.equal(
		isRedundantNestedToolSummary(
			"read",
			"Read ~/Documents/Repo/ragnarok/lani-web/package.json:1-40",
			{ path: `${cwd}/lani-web/package.json` },
			cwd,
		),
		true,
	);
	assert.equal(
		isRedundantNestedToolSummary("edit", "Edit src/index.ts", { path: `${cwd}/src/index.ts` }, cwd),
		true,
	);
	assert.equal(
		isRedundantNestedToolSummary("write", "Write platform/sys_os.c", { path: "lani-launcher-blood/platform/sys_os.c" }, cwd),
		true,
	);
	assert.equal(
		isRedundantNestedToolSummary("ls", "List lani-server/sql-files", { path: `${cwd}/lani-server/sql-files` }, cwd),
		true,
	);

	// Semantic summaries on path tools MUST be kept
	assert.equal(
		isRedundantNestedToolSummary("read", "Read index.ts imports", { path: "/repo/src/index.ts" }),
		false,
	);
	assert.equal(
		isRedundantNestedToolSummary("read", "Read RainField::sample", { path: "/repo/src/weather_system.cpp" }),
		false,
	);
	assert.equal(
		isRedundantNestedToolSummary("read", "Read weather_system_test.cpp tail", { path: "/repo/tests/weather_system_test.cpp" }),
		false,
	);
	assert.equal(
		isRedundantNestedToolSummary("read", "Read lani-windows-vm skill", { path: "/repo/lani-windows-vm/SKILL.md" }),
		false,
	);
	assert.equal(
		isRedundantNestedToolSummary("edit", "Add Red test for ServerWeather parsing", { path: "/repo/tests/weather_system_test.cpp" }),
		false,
	);

	// Non-path tools (bash) ALWAYS keep their summary
	assert.equal(
		isRedundantNestedToolSummary("bash", "Check achievement_tracking.txt", {
			command: "rg -n foo achievement_tracking.txt",
		}),
		false,
	);

	// Screenshot regression: 4 reads with path-echo toolSummary collapse to 4 tight lines without blank gaps
	const renderedCompact = formatCodemodeCalls(
		[
			{
				name: "read",
				args: JSON.stringify({
					path: "lani-launcher-blood/platform/sys_os.c",
					offset: 1,
					limit: 260,
					toolSummary: "Read lani-launcher-blood/platform/sys_os.c:1",
				}),
				status: "ok",
				durationMs: 4,
			},
			{
				name: "read",
				args: JSON.stringify({
					path: "lani-launcher-blood/platform/sys_os.blood",
					offset: 1,
					limit: 180,
					toolSummary: "Read lani-launcher-blood/platform/sys_os.blood:1",
				}),
				status: "ok",
				durationMs: 2,
			},
			{
				name: "read",
				args: JSON.stringify({
					path: "lani-launcher-blood/patch/orchestrator.blood",
					offset: 1,
					limit: 180,
					toolSummary: "Read lani-launcher-blood/patch/orchestrator.blood:1",
				}),
				status: "ok",
				durationMs: 3,
			},
			{
				name: "read",
				args: JSON.stringify({
					path: "lani-launcher-blood/main.blood",
					offset: 1,
					limit: 220,
					toolSummary: "Read lani-launcher-blood/main.blood:1",
				}),
				status: "ok",
				durationMs: 2,
			},
		],
		false,
		theme,
		undefined,
		{ cwd },
	);
	assert.doesNotMatch(renderedCompact, /<i>/);
	assert.equal(renderedCompact.split("\n").length, 4);

	// Mixed batch keeps only semantic summary and suppresses path-echo summary
	const renderedMixed = formatCodemodeCalls(
		[
			{
				name: "read",
				args: JSON.stringify({
					path: "src/a.ts",
					offset: 1,
					limit: 50,
					toolSummary: "Read src/a.ts:1",
				}),
				status: "ok",
				durationMs: 2,
			},
			{
				name: "read",
				args: JSON.stringify({
					path: "src/b.ts",
					offset: 10,
					limit: 40,
					toolSummary: "Read token refresh guard",
				}),
				status: "ok",
				durationMs: 3,
			},
		],
		false,
		theme,
		undefined,
		{ cwd },
	);
	assert.doesNotMatch(renderedMixed, /Read src\/a\.ts:1/);
	assert.match(renderedMixed, /<i><thinkingText>Read token refresh guard<\/thinkingText><\/i>/);
});
