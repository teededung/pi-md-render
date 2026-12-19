import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Box, Container, Spacer, Text } from "@earendil-works/pi-tui";
import { noMath } from "../src/render/context.ts";
import { createDiffToolRendererResolver, formatShadedDiffLine, renderShadedPiDiff } from "../src/render/diff.ts";
import { renderMarkdown } from "../src/render/rich-markdown.ts";
import { colorizeShellOutput } from "../src/render/shell.ts";
import { loadDiffStyle, normalizeDiffStyle, saveDiffStyle, state } from "../src/state.ts";
import { createStyle, type ThemeLike } from "../src/style.ts";
import { darkTheme } from "./theme.ts";

function makeCardTheme(appearance: "light" | "dark" = "dark"): ThemeLike {
	const base = darkTheme();
	return {
		...base,
		appearance,
		getBgAnsi: (color: string) =>
			color === "toolSuccessBg"
				? "\x1b[48;2;28;38;30m"
				: color === "toolPendingBg"
					? "\x1b[48;2;32;34;42m"
					: "\x1b[48;2;45;25;25m",
	};
}

test("diffStyle settings persist cleanly without disturbing unrelated keys or malformed JSON", () => {
	assert.equal(normalizeDiffStyle("SHADED"), "shaded");
	assert.equal(normalizeDiffStyle("tinted"), "shaded");
	assert.equal(normalizeDiffStyle("pi"), "pi");
	assert.equal(normalizeDiffStyle("unknown"), undefined);

	const dir = mkdtempSync(path.join(tmpdir(), "pi-md-diff-settings-"));
	try {
		const settingsPath = path.join(dir, "settings.json");
		assert.equal(loadDiffStyle(settingsPath), "pi");

		writeFileSync(settingsPath, JSON.stringify({ theme: "dark", other: 42 }), "utf8");
		assert.equal(saveDiffStyle("shaded", settingsPath), true);
		const saved = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
		assert.equal(saved.theme, "dark");
		assert.equal(saved.other, 42);
		assert.deepEqual(saved.betterRender, { diffStyle: "shaded" });
		assert.equal(loadDiffStyle(settingsPath), "shaded");

		// Malformed settings.json must never be overwritten
		writeFileSync(settingsPath, "{ invalid json", "utf8");
		assert.equal(saveDiffStyle("pi", settingsPath), false);
		assert.equal(readFileSync(settingsPath, "utf8"), "{ invalid json");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("renderShadedPiDiff highlights removed/added lines with card background preservation and intra-line emphasis", () => {
	const dark = makeCardTheme("dark");
	const diff = [
		" 90  const MAX_OPEN_SESSIONS = 8;",
		"-92  const MAX_MODEL_LIVENESS_GRACES = 3;",
		"+92  const MAX_MODEL_LIVENESS_GRACES = 6;",
	].join("\n");

	const rendered = renderShadedPiDiff(diff, dark, "toolSuccessBg");
	const lines = rendered.split("\n");
	assert.equal(lines.length, 3);
	// Context stays unshaded; removed & added get dark red/green pills + intra-line accent on 3 -> 6
	assert.ok(!lines[0]!.includes("\x1b[48;2;"));
	assert.match(lines[0]!, /const MAX_OPEN_SESSIONS = 8;/);
	assert.ok(lines[1]!.includes("\x1b[48;2;76;20;20m"));
	assert.ok(lines[1]!.includes("\x1b[48;2;127;29;29m\x1b[38;2;254;226;226m3\x1b[48;2;76;20;20m"));
	assert.ok(lines[1]!.endsWith("\x1b[39m\x1b[48;2;28;38;30m"));
	assert.ok(lines[2]!.includes("\x1b[48;2;20;70;32m"));
	assert.ok(lines[2]!.includes("\x1b[48;2;22;101;52m\x1b[38;2;220;252;231m6\x1b[48;2;20;70;32m"));
	assert.ok(lines[2]!.endsWith("\x1b[39m\x1b[48;2;28;38;30m"));

	// Light appearance adapts to pastel red/green pills
	const lightLine = formatShadedDiffLine("added", "+const x = 1;", "light");
	assert.ok(lightLine.includes("\x1b[48;2;230;255;236m\x1b[38;2;17;99;41m"));
	assert.ok(lightLine.endsWith("\x1b[39m\x1b[49m"));
});

test("createDiffToolRendererResolver shades edit preview/result in shaded mode and stays idle in pi mode", () => {
	const prevStyle = state.diffStyle;
	const prevEnabled = state.enabled;
	state.enabled = true;
	const theme = makeCardTheme("dark");
	const basePiOutput = "PLAIN_PI_RENDERDIFF";
	const rawDiff = "-10  oldValue();\n+10  newValue();";

	const resolver = createDiffToolRendererResolver();
	const fakeBox = Object.assign(new Box(1, 0, (s) => s), {
		preview: { diff: rawDiff, firstChangedLine: 10 },
		settledError: false,
	});
	const diffTextChild = new Text(basePiOutput, 0, 0);
	fakeBox.addChild(new Text("edit foo.ts", 0, 0));
	fakeBox.addChild(new Spacer(1));
	fakeBox.addChild(diffTextChild);

	const resultContainer = new Container();
	const resultTextChild = new Text(basePiOutput, 0, 0);
	resultContainer.addChild(new Spacer(1));
	resultContainer.addChild(resultTextChild);

	const wrapped = resolver("edit", () => ({
		renderShell: "self",
		renderCall: () => {
			diffTextChild.setText(basePiOutput);
			return { inner: fakeBox } as any;
		},
		renderResult: () => {
			diffTextChild.setText(basePiOutput);
			resultTextChild.setText(basePiOutput);
			return resultContainer;
		},
	}))!;

	try {
		state.diffStyle = "pi";
		wrapped.renderCall!({}, theme, {});
		assert.equal((diffTextChild as unknown as { text: string }).text, basePiOutput);
		wrapped.renderResult!({ details: { diff: rawDiff } }, { expanded: false, isPartial: false }, theme, {
			state: { callComponent: { inner: fakeBox } },
		});
		assert.equal((resultTextChild as unknown as { text: string }).text, basePiOutput);

		state.diffStyle = "shaded";
		wrapped.renderCall!({}, theme, {});
		assert.ok((diffTextChild as unknown as { text: string }).text.includes("\x1b[48;2;76;20;20m"));
		assert.ok((diffTextChild as unknown as { text: string }).text.includes("\x1b[48;2;20;70;32m"));

		wrapped.renderResult!({ details: { diff: rawDiff } }, { expanded: false, isPartial: false }, theme, {
			state: { callComponent: { inner: fakeBox } },
		});
		assert.ok((resultTextChild as unknown as { text: string }).text.includes("\x1b[48;2;76;20;20m"));
		assert.ok((resultTextChild as unknown as { text: string }).text.includes("\x1b[48;2;20;70;32m"));
	} finally {
		state.diffStyle = prevStyle;
		state.enabled = prevEnabled;
	}
});

test("bash unified diffs and Markdown ```diff code blocks adopt shaded theme when diffStyle is shaded", () => {
	const prevStyle = state.diffStyle;
	const theme = makeCardTheme("dark");
	try {
		state.diffStyle = "shaded";

		const shellDiff = colorizeShellOutput(
			"diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-old()\n+new()\n",
			theme,
			undefined,
			{ cardBg: "\x1b[48;2;28;38;30m" },
		).split("\n");
		assert.ok(shellDiff[4]!.startsWith("\x1b[48;2;76;20;20m"));
		assert.ok(shellDiff[4]!.endsWith("\x1b[39m\x1b[48;2;28;38;30m"));
		assert.ok(shellDiff[5]!.startsWith("\x1b[48;2;20;70;32m"));

		const styleShaded = createStyle(theme, () => undefined);
		const mdLines = renderMarkdown("```diff\n-old()\n+new()\n```", 40, {
			style: styleShaded,
			math: noMath,
			streaming: false,
		});
		const body = mdLines.join("\n");
		assert.ok(body.includes("\x1b[48;2;76;20;20m"));
		assert.ok(body.includes("\x1b[48;2;20;70;32m"));

		state.diffStyle = "pi";
		const stylePi = createStyle(theme, () => undefined);
		assert.notEqual(stylePi.key, styleShaded.key);
	} finally {
		state.diffStyle = prevStyle;
	}
});
