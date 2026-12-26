import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ToolAnnotations, ToolExposure } from "@earendil-works/pi-coding-agent";

import piHleditDiffExtension from "../index.ts";
import { HLEDIT_APPLY_FILE_CHANGES_TOOL, HLEDIT_READ_ANCHORS_TOOL, HLEDIT_SEARCH_ANCHORS_TOOL } from "../src/active-tools.ts";
import { computeAnchorTag } from "../src/anchor-hash.ts";
import { ReadEvidenceStore } from "../src/read-evidence.ts";
import { formatReadMetadata } from "../src/read-result.ts";
import type { TextResult } from "../src/result.ts";
import { MAX_RECOVERY_TEXT_BYTES } from "../src/read-recovery.ts";
import { prepareFileChangeArguments } from "../src/prepare-arguments.ts";
import { recordAnchoredFileOperations } from "../src/compaction-files.ts";

type ExtensionEventListener = (event: never, context: never) => unknown;
type RegisteredTool = {
	name: string;
	exposure?: ToolExposure;
	annotations?: ToolAnnotations;
	renderShell?: "default" | "self";
	label?: string;
	description?: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
	parameters?: unknown;
	prepareArguments?: (args: unknown) => unknown;
	execute: (toolCallId: string, params: never, signal: AbortSignal | undefined, onUpdate: undefined, context: { cwd: string }) => Promise<TextResult>;
};

async function registerExtensionForTest(): Promise<{
	registeredTools: Map<string, RegisteredTool>;
	eventListeners: Map<string, ExtensionEventListener>;
}> {
	const registeredTools = new Map<string, RegisteredTool>();
	const eventListeners = new Map<string, ExtensionEventListener>();
	let activeTools = ["read", "edit", "bash"];
	const pi = {
		registerTool(tool: RegisteredTool) {
			registeredTools.set(tool.name, tool);
		},
		registerCommand() {},
		on(eventName: string, listener: ExtensionEventListener) {
			eventListeners.set(eventName, listener);
		},
		getSettings() { return {}; },
		getAllTools() {
			return [...new Set(["read", "edit", ...registeredTools.keys()])].map((name) => ({
				name, ...registeredTools.get(name), sourceInfo: { source: registeredTools.has(name) ? "local" : "builtin", path: registeredTools.has(name) ? "test-extension.ts" : name },
			}));
		},
		getActiveTools() {
			return [...activeTools];
		},
		setActiveTools(next: string[]) {
			activeTools = [...next];
		},
	};

	piHleditDiffExtension(pi as never);
	await eventListeners.get("session_start")!({} as never, { cwd: process.cwd(), hasUI: false, sessionManager: { getBranch: () => [] } } as never);
	return { registeredTools, eventListeners };
}

test("anchored tools preserve native read exposure and declare local read/write hints", async () => {
	const { registeredTools, eventListeners } = await registerExtensionForTest();
	assert.deepEqual([...registeredTools.keys()], ["read", HLEDIT_READ_ANCHORS_TOOL, HLEDIT_SEARCH_ANCHORS_TOOL, HLEDIT_APPLY_FILE_CHANGES_TOOL]);
	for (const tool of registeredTools.values()) {
		assert.equal(tool.exposure, tool.name === "read" ? undefined : "model-only");
		assert.deepEqual(tool.annotations, tool.name === HLEDIT_APPLY_FILE_CHANGES_TOOL
			? { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
			: { readOnlyHint: true, openWorldHint: false });
		assert.notEqual(tool.renderShell, "self", `${tool.name} must retain the native tool background`);
	}
	assert.equal(eventListeners.has("tool_result"), false);
});

test("feedback recovery diagnostics preserve safety and give actionable next steps", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), ".hledit-feedback-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const { registeredTools } = await registerExtensionForTest();
	const call = (name: string, params: unknown) => registeredTools.get(name)!.execute("feedback", params as never, undefined, undefined, { cwd: directory });
	const read = (path: string, windows = [{ offset: 1, limit: 160 }]) => call(HLEDIT_READ_ANCHORS_TOOL, { path, windows });
	const apply = (path: string, proof_id: string | undefined, changes: Array<Record<string, unknown>>) => call(HLEDIT_APPLY_FILE_CHANGES_TOOL, { path, proof_id, changes });
	await writeFile(join(directory, "other.txt"), "other\n");
	const other = await read("other.txt");

	await t.test("shifted targets reuse original proof; a mixed endpoint rejects the full batch until reviewed", async () => {
		const path = "shift.txt";
		const target = join(directory, path);
		const rows = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
		await writeFile(target, rows.join("\n") + "\n");
		const original = await call("read", { path: target });
		assert.deepEqual(original.content[0]!.text.split("\n").slice(0, 2), ["File: shift.txt", `proof_id: ${original.details.proofId}`]);
		const anchor = (n: number) => original.details.read!.lines[n - 1]!.anchor;
		const first = await apply(path, original.details.proofId, [{ action: "insert_before", anchors: [anchor(1)], lines: "a\nb\nc\nd" }]);
		assert.equal(first.details.disposition, "succeeded");
		const second = await apply(path, original.details.proofId, [{ action: "insert_after", anchors: [anchor(2)], lines: "e\nf\ng" }]);
		assert.equal(second.details.disposition, "succeeded");
		assert.equal(second.details.resolvedAnchors?.[0]?.current, `6#${anchor(2).slice(-3)}`);
		const before = await readFile(target, "utf8");
		const batch = (end: string) => [
			{ action: "replace", anchors: ["5#" + anchor(1).slice(-3)], lines: "FIRST" },
			{ action: "replace", anchors: ["14#" + anchor(7).slice(-3), end], lines: "merged" },
		];
		const rejected = await apply(path, second.details.proofId, batch(`16#${anchor(10).slice(-3)}`));
		assert.equal(rejected.details.disposition, "rejected");
		assert.equal(rejected.details.error?.anchorMismatchLine, 16);
		assert.match(rejected.content[0]!.text, /changes\[1\]\.anchors\[1\] mismatch: 16#/);
		const recovered = rejected.details.recoveredReads!.flatMap((page) => page.lines);
		assert.deepEqual(recovered.map((r) => r.line), [12, 13, 14, 15, 16, 17, 18]);
		assert.equal(await readFile(target, "utf8"), before);
		const retry = await apply(path, rejected.details.proofId, batch(recovered.find((r) => r.line === 16)!.anchor));
		assert.equal(retry.details.disposition, "succeeded");
		assert.equal(await readFile(target, "utf8"), before.replace("line 1\n", "FIRST\n").replace("line 7\nline 8\nline 9\n", "merged\n"));
	});

	await t.test("nearby mismatches still share a recovery page instead of exhausting the page budget", async () => {
		const path = "nearby.txt";
		const source = Array.from({ length: 60 }, (_, i) => `row ${i + 1}\n`).join("");
		await writeFile(join(directory, path), source);
		const initial = await read(path);
		const changes = [10, 18, 26, 34, 42].map((line) => ({
			action: "replace", lines: "reject", anchors: [`${line}#${initial.details.read!.lines[line - 1]!.anchor.endsWith("AAA") ? "BBB" : "AAA"}`],
		}));
		const result = await apply(path, initial.details.proofId, changes);
		assert.equal(result.details.error?.nextAction, "review_and_retry");
		assert.equal(result.details.recoveredReads?.length, 1);
		assert.ok(result.details.recoveredReads![0]!.lines.some((row) => row.line === 42));
		assert.equal(await readFile(join(directory, path), "utf8"), source);
	});
	await t.test("reused tokens accept the newly published proof and reject consumed historical targets", async () => {
		for (const [index, text] of ["", "end", "}"].entries()) {
			const path = `reuse-${index}.txt`;
			await writeFile(join(directory, path), `${text}\n${text}\n`);
			const initial = await read(path);
			const [first, last] = initial.details.read!.lines;
			const replacementLines = text === "" ? "\n" : text;
			const changed = await apply(path, initial.details.proofId, [{ action: "replace", anchors: first!.anchor === last!.anchor ? [first!.anchor] : [first!.anchor, last!.anchor], lines: replacementLines }]);
			assert.equal(changed.details.disposition, "succeeded");
			assert.notEqual(changed.details.proofId, initial.details.proofId);
			assert.doesNotMatch(changed.content[0]!.text, /requiring explicit reread/);
			assert.ok(changed.content[0]!.text.includes(first!.anchor));
			const deletion = [{ action: "replace", anchors: [first!.anchor], lines: "" }];
			const wrongFile = await apply(path, other.details.proofId, deletion);
			assert.match(wrongFile.content[0]!.text, /was issued for.*other\.txt.*not/);
			assert.equal(wrongFile.details.error?.proofIdIssue, "wrong_file");
			assert.doesNotMatch(wrongFile.content[0]!.text, /lost its unique identity|Correct the request anchors/);
			const unknownProof = await apply(path, "unknown-feedback-proof", deletion);
			assert.match(unknownProof.content[0]!.text, /proof_id unknown-feedback-proof is unknown or expired/);
			assert.doesNotMatch(unknownProof.content[0]!.text, /lost its unique identity/);
			const blocked = await apply(path, initial.details.proofId, deletion);
			assert.equal(blocked.details.disposition, "rejected");
			assert.equal(blocked.details.error?.code, "target_consumed");
			assert.equal(await readFile(join(directory, path), "utf8"), `${text}\n`);
			const zero = await call(HLEDIT_SEARCH_ANCHORS_TOOL, { path, pattern: "missing-feedback-token", literal: true });
			assert.equal(zero.details.proofId, changed.details.proofId);
			const deleted = await apply(path, changed.details.proofId, deletion);
			assert.equal(deleted.details.disposition, "succeeded");
			assert.equal(await readFile(join(directory, path), "utf8"), "");
			const empty = await read(path);
			assert.match(empty.content[0]!.text, /file is empty[\s\S]*use write/i);
		}
	});

	await t.test("out-of-range starts, ends and empty targets stop recovery without repeating invalid reads", async () => {
		for (const kind of ["start", "end", "empty"]) {
			const path = `range-${kind}.txt`;
			await writeFile(join(directory, path), "one\ntwo\n");
			const initial = await read(path, [{ offset: 1, limit: 1 }]);
			const first = initial.details.read!.lines[0]!.anchor;
			if (kind === "empty") await writeFile(join(directory, path), "");
			const result = await apply(path, initial.details.proofId, [{ action: "replace", anchors: kind === "end" ? [first, "3#aaa"] : ["9999#aaa"], lines: "X" }]);
			assert.equal(result.details.disposition, "rejected");
			assert.match(result.content[0]!.text, /Stop this recovery plan/);
			assert.doesNotMatch(result.content[0]!.text, /Remaining read windows|offset: 9999/);
			assert.equal(await readFile(join(directory, path), "utf8"), kind === "empty" ? "" : "one\ntwo\n");
		}
		const last = await read("range-start.txt", [{ offset: 2, limit: 2000 }]);
		assert.equal(last.details.read!.actual.lineCount, 1);
		assert.equal(last.details.read!.eof, true);
	});

	await t.test("merged windows page at 96 KiB and prove only complete returned lines, live and on replay", async () => {
		const path = "page.txt";
		const row = "x".repeat(30 * 1024);
		const source = `${row}\n`.repeat(5);
		await writeFile(join(directory, path), source);
		const page = await read(path, [{ offset: 1, limit: 2 }, { offset: 3, limit: 3 }]);
		const { proofId, windowsRead, evidencePath } = page.details;
		assert.equal(page.details.disposition, "succeeded");
		assert.ok(proofId && windowsRead?.truncated && evidencePath);
		assert.equal(windowsRead.windows.length, 1);
		const segment = windowsRead.windows[0]!;
		assert.deepEqual(segment.requestedWindows, [1, 2]);
		assert.deepEqual(segment.lines.map((line) => line.line), [1, 2, 3]);
		assert.ok(Buffer.byteLength(page.content[0]!.text) > 50 * 1024);
		assert.equal(segment.nextOffset, 4);
		assert.match(page.content[0]!.text, /-- next offset: 4, limit: 2 --/);
		const anchor = segment.lines.at(-1)!.anchor;
		const unseen = computeAnchorTag(4, row);
		const change = (token: string) => [{ action: "replace", anchors: [token], lines: "edited" }];
		const prefix = proofId.slice(0, 16);
		const incomplete = await apply(path, prefix, change(anchor));
		assert.equal(incomplete.details.error?.code, "invalid_proof_id");
		assert.equal(incomplete.details.error?.proofIdIssue, "incomplete");
		assert.match(incomplete.content[0]!.text, /looks incomplete.*dot and sequence number.*Do not guess/);

		const replay = new ReadEvidenceStore();
		const restore = (details: TextResult["details"]) => {
			const branch = [{ type: "message", message: { role: "toolResult", toolName: HLEDIT_READ_ANCHORS_TOOL, details } }];
			replay.restoreFromBranch({ cwd: directory, sessionManager: { getBranch: () => JSON.parse(JSON.stringify(branch)) } } as never);
		};
		for (const id of [proofId, prefix]) {
			restore({ ...page.details, proofId: id });
			assert.ok("proof" in replay.selectProof(evidencePath, [{ operation: "insert_after", anchor, lines: ["next"] }], id));
			assert.equal(replay.hasAnchor(evidencePath, unseen), false);
		}
		for (const [disposition, id] of [["rejected", undefined], ["rejected", proofId], ["succeeded", undefined]] as const) {
			restore({ ...page.details, disposition, proofId: id });
			assert.equal(replay.hasAnchor(evidencePath, anchor), false);
			assert.equal(replay.getProofId(evidencePath), undefined);
		}

		const blocked = await apply(path, proofId, change(unseen));
		assert.equal(blocked.details.error?.code, "insufficient_read_proof");
		assert.equal(await readFile(join(directory, path), "utf8"), source);
		const edited = await apply(path, proofId, change(anchor));
		assert.equal(edited.details.disposition, "succeeded");
		assert.equal((await readFile(join(directory, path), "utf8")).split("\n")[2], "edited");
	});

	await t.test("truncated disjoint windows and a lone truncated line issue no proof", async () => {
		const path = "preview.txt";
		const rows = `${"y".repeat(30 * 1024)}\n`.repeat(4);
		await writeFile(join(directory, path), `first\ngap\n${"x".repeat(100 * 1024)}\n${rows}`);
		const disjoint = await read(path, [{ offset: 1, limit: 1 }, { offset: 4, limit: 4 }]);
		assert.equal(disjoint.details.windowsRead?.windows[0]?.truncated, false);
		assert.equal(disjoint.details.windowsRead?.windows[1]?.nextOffset, 7);
		assert.match(disjoint.content[0]!.text, /No windows from this call were registered/);
		const single = await read(path, [{ offset: 3, limit: 1 }, { offset: 4, limit: 1 }]);
		assert.equal(single.details.windowsRead?.windows[0]?.lines[0]?.textTruncated, true);
		assert.match(single.content[0]!.text, /Line 3 is truncated; its anchor is not proof.\n-- next offset: 4, limit: 1 --/);
		for (const result of [disjoint, single]) {
			assert.equal(result.details.disposition, "rejected");
			assert.equal(result.details.error?.code, "incomplete_windows");
			assert.equal(result.details.proofId, undefined);
		}
		assert.match(disjoint.details.error?.message ?? "", /exceeded the shared budget/);
		assert.match(single.details.error?.message ?? "", /Source line text was truncated; no proof was created/);
	});

	await t.test("search labels distinguish file totals from the offset window, including empty windows", async () => {
		await writeFile(join(directory, "search.txt"), "L1\nx\nL2\ny\n");
		for (const offset of [1, 3, 4]) {
			const result = await call(HLEDIT_SEARCH_ANCHORS_TOOL, { path: "search.txt", pattern: "^L", offset, context: 0 });
			assert.equal(result.content[0]!.text.split("\n")[0], "File: search.txt");
			assert.equal(result.details.read!.totalMatches, 2);
			assert.equal(result.details.read!.actual.lineCount, offset === 1 ? 2 : offset === 3 ? 1 : 0);
			assert.match(result.content[0]!.text, /2 matches in file/);
			assert.match(result.content[0]!.text, offset === 4 ? /at or after line 4/ : new RegExp(`search offset ${offset}`));
		}
	});
});

test("apply returns native errors for invalid input and missing proof", async () => {
	const { registeredTools } = await registerExtensionForTest();
	const apply = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL)!;
	for (const params of [
		{ path: "target.txt" },
		{ path: "target.txt", changes: [{ action: "replace", anchors: ["1#abc"], lines: "" }] },
	]) {
		const result = await apply.execute("invalid", params as never, undefined, undefined, { cwd: process.cwd() });
		assert.equal(result.isError, true);
		assert.equal(result.details.disposition, "rejected");
	}
});

test("registered tool metadata explains the contract within its budget and names each flattened guideline", async () => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL);
	const searchTool = registeredTools.get(HLEDIT_SEARCH_ANCHORS_TOOL);
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL);
	assert.ok(readTool?.description && readTool.promptGuidelines);
	assert.ok(searchTool?.description && searchTool.promptGuidelines);
	assert.ok(applyTool?.description && applyTool.promptGuidelines);
	assert.equal(applyTool.prepareArguments, prepareFileChangeArguments);

	assert.equal(readTool.label, "read_windows");
	assert.equal(readTool.promptGuidelines.length, 1);
	assert.equal(searchTool.promptGuidelines.length, 2);
	assert.equal(applyTool.promptGuidelines.length, 4);
	for (const [tool, toolName] of [
		[readTool, HLEDIT_READ_ANCHORS_TOOL],
		[searchTool, HLEDIT_SEARCH_ANCHORS_TOOL],
		[applyTool, HLEDIT_APPLY_FILE_CHANGES_TOOL],
	] as const) {
		assert.ok(tool.description);
		assert.ok(tool.promptGuidelines);
		assert.equal(tool.promptSnippet, tool === applyTool ? "Edit files using read proof and line anchors" : undefined);
		assert.doesNotMatch(tool.description, /[\u4E00-\u9FFF]/u);
		assert.ok(tool.promptGuidelines.every((guideline) => !/[\u4E00-\u9FFF]/u.test(guideline)));
		assert.ok(tool.promptGuidelines.every((guideline) => guideline.includes(toolName)), `${toolName} guideline must name its tool`);
	}

	const readGuidelines = readTool.promptGuidelines.join(" ");
	const searchGuidelines = searchTool.promptGuidelines.join(" ");
	const applyGuidelines = applyTool.promptGuidelines.join(" ");
	assert.match(readTool.description, /text ranges[\s\S]*shared proof_id/);
	assert.match(readGuidelines, /not to fetch anchors after read/);
	assert.match(readGuidelines, /Merged continuous pages prove complete lines; disjoint segments must all fit/);
	assert.match(searchTool.description, /literal text[\s\S]*RE2 matches/);
	assert.match(searchGuidelines, /Complete returned lines can be edited directly/);
	assert.match(searchGuidelines, /use read only for unseen gaps/);
	const applySchema = JSON.stringify(applyTool.parameters);
	assert.match(`${applyTool.description} ${applySchema}`, /atomically[\s\S]*complete read proof[\s\S]*Ordered array of 1-200 file changes in pre-edit coordinates/);
	assert.match(applyGuidelines, /proof_id and anchors from the same file and evidence generation/);
	assert.match(applyGuidelines, /reuse original anchors with their original proof_id; edit verifies and remaps them/);
	assert.match(applyGuidelines, /Reread targets to combine generations/);
	assert.match(applySchema, /Copy each LN#HASH whole.*never recalculate line numbers/);
	assert.match(applyGuidelines, /replace with lines: "" deletes the range/);
	assert.match(applyGuidelines, /Use write only for new\/empty files[\s\S]*full rewrites allowed by recovery guidance/);
	assert.match(applySchema, /full proof_id for these anchors' file and generation, including the suffix/);
	assert.ok(applySchema.includes(JSON.stringify('Raw text (\\n separated). Only replace accepts "" to delete. For a blank line use "\\n". Omit unused changes; never insert "".')));

	assert.match(searchTool.description, /one text file/i);
	assert.match(searchGuidelines, /one file[\s\S]*enumerate files first[\s\S]*project-wide search/);
	assert.match(JSON.stringify(searchTool.parameters), /One text file path[\s\S]*not a directory/);
	const protocolCharacters = [readTool, searchTool, applyTool].reduce(
		(total, tool) => total
			+ JSON.stringify(tool.parameters).length
			+ (tool.description?.length ?? 0)
			+ (tool.promptGuidelines ?? []).join("").length,
		0,
	);
	assert.ok(protocolCharacters <= 6_400, `registered hledit protocol uses ${protocolCharacters} characters; expected at most 6400`);
});



test("read and search tools return structured ranges and actionable EOF errors", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL);
	const searchTool = registeredTools.get(HLEDIT_SEARCH_ANCHORS_TOOL);
	assert.ok(readTool && searchTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-read-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	await writeFile(join(directory, "target.txt"), "one\ntwo\nthree\n", "utf8");
	const context = { cwd: directory };

	const readResult = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 2, limit: 1 }] } as never, undefined, undefined, context);
	assert.equal(readResult.details.disposition, "succeeded");
	assert.equal(readResult.isError, false);
	assert.deepEqual(readResult.details.read?.actual, { firstLine: 2, lastLine: 2, lineCount: 1, totalLines: 3 });
	assert.equal(readResult.details.read?.nextOffset, 3);
	assert.match(readResult.content[0]?.text ?? "", /lines 2-2\/3; complete/);

	const searchResult = await searchTool.execute(
		"search",
		{ path: "target.txt", pattern: "two", context: 1 } as never,
		undefined,
		undefined,
		context,
	);
	assert.equal(searchResult.details.disposition, "succeeded");
	assert.equal(searchResult.isError, false);
	assert.deepEqual(searchResult.details.read?.lines.map((line) => line.text), ["one", "two", "three"]);

	const caseMissResult = await searchTool.execute("search", { path: "target.txt", pattern: "TWO" } as never, undefined, undefined, context);
	assert.equal(caseMissResult.details.disposition, "succeeded");
	assert.equal(caseMissResult.details.read?.actual.lineCount, 0);

	const ignoreCaseResult = await searchTool.execute(
		"search",
		{ path: "target.txt", pattern: "TWO", ignore_case: true } as never,
		undefined,
		undefined,
		context,
	);
	assert.equal(ignoreCaseResult.details.disposition, "succeeded");
	assert.deepEqual(ignoreCaseResult.details.read?.lines.map((line) => line.text), ["two"]);
	assert.equal(ignoreCaseResult.details.read?.requested.ignoreCase, true);

	const rangeError = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 4, limit: 1 }] } as never, undefined, undefined, context);
	assert.equal(rangeError.details.disposition, "rejected");
	assert.equal(rangeError.isError, true);
	assert.equal(rangeError.details.error?.message, "Starting line 4 is outside the file range (3 total lines).");
	assert.equal(rangeError.content[0]?.text.split("\n", 1)[0], "Starting line 4 is outside the file range (3 total lines).");
});

test("read and search continue after an oversized source line", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-long-line-page-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	await writeFile(join(directory, "target.txt"), `${"x".repeat(70_000)}\nother\nlater\n`);
	for (const name of [HLEDIT_READ_ANCHORS_TOOL, HLEDIT_SEARCH_ANCHORS_TOOL]) {
		const tool = registeredTools.get(name)!;
		const params = (offset: number) => name === HLEDIT_READ_ANCHORS_TOOL
			? { path: "target.txt", windows: [{ offset, limit: 10 }] }
			: { path: "target.txt", pattern: "x|later", offset, limit: 10 };
		const first = await tool.execute("first", params(1) as never, undefined, undefined, { cwd: directory });
		assert.equal(first.details.disposition, "succeeded");
		assert.equal(first.details.read?.textTruncated, true);
		assert.equal(first.details.read?.nextOffset, 2);
		assert.match(first.content[0]!.text, name === HLEDIT_READ_ANCHORS_TOOL
			? /continue with offset: 2, limit: 2/ : /continue with offset 2/);
		const next = await tool.execute("next", params(first.details.read!.nextOffset!) as never, undefined, undefined, { cwd: directory });
		assert.equal(next.details.disposition, "succeeded");
		assert.equal(next.details.read?.textTruncated, false);
		assert.equal(next.details.read?.lines.at(-1)?.text, "later");
		assert.equal(next.details.read?.nextOffset, undefined);
	}
});

test("search tool accepts a near-limit result at EOF", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const searchTool = registeredTools.get(HLEDIT_SEARCH_ANCHORS_TOOL);
	assert.ok(searchTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-near-budget-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const line = "x".repeat(49 * 1024);
	await writeFile(join(directory, "target.txt"), `${line}\nnot-a-match\n`, "utf8");

	const result = await searchTool.execute(
		"search",
		{ path: "target.txt", pattern: "x", offset: 1, limit: 2000 } as never,
		undefined,
		undefined,
		{ cwd: directory },
	);
	assert.equal(result.details.disposition, "succeeded");
	assert.deepEqual(result.details.read?.actual, { firstLine: 1, lastLine: 1, lineCount: 1, totalLines: 2 });
	assert.equal(result.details.read?.truncated, false);
	assert.equal(result.details.read?.nextOffset, undefined);
	assert.equal(result.details.read?.textTruncated, false);
});

test("search tool explains RE2 rejections instead of echoing a bare error code", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const searchTool = registeredTools.get(HLEDIT_SEARCH_ANCHORS_TOOL);
	assert.ok(searchTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-search-pattern-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	await writeFile(join(directory, "target.txt"), "alpha\nbravo\n", "utf8");

	// RE2 没有 lookahead，这是模型最高频的正则错误；正文必须给出可操作的替代路径。
	const invalid = await searchTool.execute(
		"search",
		{ path: "target.txt", pattern: "alpha(?=x)" } as never,
		undefined,
		undefined,
		{ cwd: directory },
	);
	assert.equal(invalid.details.disposition, "rejected");
	assert.equal(invalid.details.error?.code, "pattern");
	assert.equal(invalid.isError, true);
	assert.match(invalid.details.error?.message ?? "", /not a valid RE2 regular expression/);
	assert.match(invalid.details.error?.hint ?? "", /lookahead, lookbehind, or backreferences/);
	assert.match(invalid.details.error?.hint ?? "", /literal:true/);
	const invalidText = invalid.content[0]?.text ?? "";
	assert.match(invalidText, /Suggestion: /);
	assert.doesNotMatch(invalidText, /^hledit rejected this read \(error code: pattern\)\.$/m);

	const broad = await searchTool.execute(
		"search",
		{ path: "target.txt", pattern: ".*" } as never,
		undefined,
		undefined,
		{ cwd: directory },
	);
	assert.equal(broad.details.disposition, "rejected");
	assert.equal(broad.details.error?.code, "broad_pattern");
	assert.match(broad.details.error?.message ?? "", /unconstrained wildcard/);
	assert.match(broad.details.error?.hint ?? "", /Use read/);
});

test("apply tool returns inline updated anchors from bundled batch", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL);
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL);
	assert.ok(readTool && applyTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	await writeFile(join(directory, "target.txt"), "one\ntwo\nthree\n", "utf8");
	const context = { cwd: directory };

	const readResult = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 2, limit: 1 }] } as never, undefined, undefined, context);
	const anchor = readResult.details.read?.lines[0]?.anchor;
	assert.ok(anchor);
	assert.ok(readResult.details.proofId);
	assert.match(readResult.content[0]?.text ?? "", new RegExp(`proof_id: ${readResult.details.proofId}`));
	const applyResult = await applyTool.execute(
		"apply",
		{ path: "target.txt", proof_id: readResult.details.proofId, changes: [{ action: "replace", anchors: [anchor], lines: "TWO" }] } as never,
		undefined,
		undefined,
		context,
	);

	assert.equal(applyResult.details.disposition, "succeeded");
	assert.equal(applyResult.isError, false);
	const resultText = applyResult.content[0]?.text ?? "";
	assert.match(resultText, /^File: target\.txt\nApplied 1 change; line delta: \+1 -1\.\n\nNew output anchors \(submitted text verified\):\n/);
	assert.doesNotMatch(resultText, /TWO/);
	assert.notEqual(applyResult.details.proofId, readResult.details.proofId);
	assert.equal(resultText.split("\n").at(-1), `proof_id: ${applyResult.details.proofId}`);
	assert.equal(resultText.match(/^New output anchors \(submitted text verified\):$/gm)?.length, 1);
	assert.ok(resultText.length < 350);
	assert.doesNotMatch(resultText, /Later changes inside this span/);
	assert.equal(await readFile(join(directory, "target.txt"), "utf8"), "one\nTWO\nthree\n");
});

test("apply tool reports a no-op without touching the target", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL);
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL);
	assert.ok(readTool && applyTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-noop-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	await writeFile(target, "one\ntwo\nthree\n", "utf8");
	const fixedTime = new Date("2020-09-13T12:26:40.000Z");
	await utimes(target, fixedTime, fixedTime);
	const before = await stat(target);
	const context = { cwd: directory };

	const readResult = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 2, limit: 1 }] } as never, undefined, undefined, context);
	const anchor = readResult.details.read?.lines[0]?.anchor;
	assert.ok(anchor);
	const applyResult = await applyTool.execute(
		"apply",
		{ path: "target.txt", proof_id: readResult.details.proofId, changes: [{ action: "replace", anchors: [anchor], lines: "two" }] } as never,
		undefined,
		undefined,
		context,
	);

	const after = await stat(target);
	assert.equal(applyResult.details.disposition, "succeeded");
	assert.equal(applyResult.details.contentChanged, false);
	assert.match(applyResult.content[0]?.text ?? "", /No changes were needed/);
	assert.equal(applyResult.details.proofId, readResult.details.proofId);
	assert.equal(applyResult.content[0]?.text.split("\n").at(-1), `proof_id: ${readResult.details.proofId}`);
	assert.equal(after.mtimeMs, before.mtimeMs);
});

test("apply tool returns a complete produced span for a long-line file", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL);
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL);
	assert.ok(readTool && applyTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-long-context-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	const originalLines = Array.from({ length: 10 }, (_, index) => `line-${index + 1}-${"x".repeat(1500)}`);
	await writeFile(target, `${originalLines.join("\n")}\n`, "utf8");
	const context = { cwd: directory };

	const readResult = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 5, limit: 1 }] } as never, undefined, undefined, context);
	const anchor = readResult.details.read?.lines[0]?.anchor;
	assert.ok(anchor);
	const applyResult = await applyTool.execute(
		"apply",
		{ path: "target.txt", proof_id: readResult.details.proofId, changes: [{ action: "replace", anchors: [anchor], lines: "CHANGED" }] } as never,
		undefined,
		undefined,
		context,
	);

	assert.equal(applyResult.details.disposition, "succeeded");
	// span 只覆盖产出行，不再携带上下文：长行文件的单行替换也能完整返回。
	const spans = applyResult.details.updatedAnchorSpans;
	assert.equal(spans?.length, 1);
	const updatedLine = spans?.[0]?.lines.find((line) => line.line === 5);
	assert.ok(updatedLine);
	assert.equal(applyResult.content[0]?.text ?? "", `File: target.txt\nApplied 1 change; line delta: +1 -1.\n\nNew output anchors (submitted text verified):\n- changes[0].anchors: ["${updatedLine.anchor}"] (1 line)\n\nproof_id: ${applyResult.details.proofId}`);
	assert.equal(spans?.[0]?.truncated, false);
	assert.equal(spans?.[0]?.lines.length, 1);
	assert.equal((await readFile(target, "utf8")).split(/\r?\n/)[4], "CHANGED");
});

test("apply tool lists only produced lines for a wide multi-change batch", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL);
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL);
	assert.ok(readTool && applyTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-wide-batch-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	await writeFile(target, `${Array.from({ length: 200 }, (_, index) => `line ${index + 1}`).join("\n")}\n`, "utf8");
	const context = { cwd: directory };

	const readResult = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 1, limit: 200 }] } as never, undefined, undefined, context);
	const anchorAt = (line: number) => readResult.details.read?.lines.find((entry) => entry.line === line)?.anchor;
	const first = anchorAt(10);
	const last = anchorAt(180);
	assert.ok(first && last);

	const applyResult = await applyTool.execute(
		"apply",
		{
			path: "target.txt",
			proof_id: readResult.details.proofId,
			changes: [
				{ action: "replace", anchors: [first, first], lines: "FIRST" },
				{ action: "replace", anchors: [last], lines: "LAST" },
			],
		} as never,
		undefined,
		undefined,
		context,
	);

	assert.equal(applyResult.details.disposition, "succeeded");
	const resultText = applyResult.content[0]?.text ?? "";
	// 每个变更各得一个产出 span：相距很远的两处修改都返回新锚点，且不混入未变更的上下文行。
	assert.match(resultText, /^File: target\.txt\nApplied 2 changes; line delta: \+2 -2\.\n\nNew output anchors \(submitted text verified\):\n- changes\[0\]\.anchors: \["10#[A-Za-z0-9_-]{3}"\] \(1 line\)\n- changes\[1\]\.anchors: \["180#[A-Za-z0-9_-]{3}"\] \(1 line\)\n/);
	assert.doesNotMatch(resultText, /Updated anchors are incomplete/);
	assert.doesNotMatch(resultText, /:line \d+/);
	assert.ok(resultText.length < 350);

	assert.equal(applyResult.details.updatedAnchorSpans?.length, 2);
	const written = (await readFile(target, "utf8")).split(/\r?\n/);
	assert.equal(written[9], "FIRST");
	assert.equal(written[179], "LAST");
});
test("apply tool deleting the only line leaves an empty file", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL);
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL);
	assert.ok(readTool && applyTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-empty-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	await writeFile(target, "only\n", "utf8");
	const context = { cwd: directory };

	const readResult = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 1, limit: 1 }] } as never, undefined, undefined, context);
	const anchor = readResult.details.read?.lines[0]?.anchor;
	assert.ok(anchor);
	const applyResult = await applyTool.execute(
		"apply",
		{ path: "target.txt", proof_id: readResult.details.proofId, changes: [{ action: "replace", anchors: [anchor], lines: "" }] } as never,
		undefined,
		undefined,
		context,
	);

	assert.equal(applyResult.details.disposition, "succeeded");
	// 纯删除没有产出 span：模型正文不含 anchor 块，details 记录空 span列表。
	assert.doesNotMatch(applyResult.content[0]?.text ?? "", /Updated anchors/);
	assert.deepEqual(applyResult.details.updatedAnchorSpans, []);
	assert.ok(applyResult.details.proofId);
	assert.notEqual(applyResult.details.proofId, readResult.details.proofId);
	const followup = await applyTool.execute("empty-followup", { path: "target.txt", proof_id: applyResult.details.proofId, changes: [{ action: "replace", anchors: [anchor], lines: "" }] } as never, undefined, undefined, context);
	assert.equal(followup.details.error?.code, "invalid_anchor_range");
	assert.doesNotMatch(followup.content[0]!.text, /offset:/);
	assert.equal(await readFile(target, "utf8"), "");
});

test("apply tool accepts batched single-line expansions with replacement semantics", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL);
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL);
	assert.ok(readTool && applyTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-expansion-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	await writeFile(target, "one\ntwo\nthree\nfour\nfive\n", "utf8");
	const context = { cwd: directory };
	const readResult = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 2, limit: 3 }] } as never, undefined, undefined, context);
	const first = readResult.details.read?.lines[0]?.anchor;
	const second = readResult.details.read?.lines[2]?.anchor;
	assert.ok(first && second);

	const applyResult = await applyTool.execute(
		"apply",
		{
			path: "target.txt",
			proof_id: readResult.details.proofId,
			changes: [
				{ action: "replace", anchors: [first], lines: "two\ninserted-after-two" },
				{ action: "replace", anchors: [second], lines: "four\ninserted-after-four" },
			],
		} as never,
		undefined,
		undefined,
		context,
	);

	assert.equal(applyResult.details.disposition, "succeeded");
	assert.equal(applyResult.isError, false);
	assert.equal(applyResult.details.error, undefined);
	assert.equal(applyResult.details.editsApplied, 2);
	assert.deepEqual(applyResult.details.editDeltas, [
		{ oldStart: 2, oldEnd: 2, delta: 1 },
		{ oldStart: 4, oldEnd: 4, delta: 1 },
	]);
	assert.ok(applyResult.details.proofId);
	assert.notEqual(applyResult.details.proofId, readResult.details.proofId);
	assert.deepEqual(applyResult.details.updatedAnchorSpans?.flatMap((span) => span.lines.map((line) => line.text)), [
		"two", "inserted-after-two", "four", "inserted-after-four",
	]);
	assert.equal(await readFile(target, "utf8"), "one\ntwo\ninserted-after-two\nthree\nfour\ninserted-after-four\nfive\n");
});

test("apply tool rejects an anchor token pasted into lines instead of writing it to disk", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL);
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL);
	assert.ok(readTool && applyTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	await writeFile(target, "const a = 1;\nconst b = 2;\nconst c = 3;\n", "utf8");
	const context = { cwd: directory };

	const readResult = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 2, limit: 1 }] } as never, undefined, undefined, context);
	const anchor = readResult.details.read?.lines[0]?.anchor;
	assert.ok(anchor);

	// 模型把 read 输出的 "LN#HASH:text" 展示格式整行抄进了替换内容。
	const applyResult = await applyTool.execute(
		"apply",
		{ path: "target.txt", proof_id: readResult.details.proofId, changes: [{ action: "replace", anchors: [anchor], lines: `${anchor}:const b = 20;` }] } as never,
		undefined,
		undefined,
		context,
	);

	assert.equal(applyResult.details.disposition, "rejected");
	assert.deepEqual(applyResult.details.error, {
		code: "anchor_token_in_lines",
			message: `changes[0] pasted the anchor token ${anchor} into lines; strip the prefix instead of rereading.`,
		changeNumber: 1,
	});
	const text = applyResult.content[0]?.text ?? "";
	assert.match(text, /The atomic batch was rejected; no content was written/);
	assert.match(text, new RegExp(`Line 1 of lines begins with ${anchor}:`));
	assert.match(text, /Rereading the file cannot resolve this/);
	assert.equal(await readFile(target, "utf8"), "const a = 1;\nconst b = 2;\nconst c = 3;\n");
});

test("apply tool rejects read output pasted into an insert even when the tokens were not submitted as anchors", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL);
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL);
	assert.ok(readTool && applyTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	const original = "const a = 1;\nconst b = 2;\nconst c = 3;\n";
	await writeFile(target, original, "utf8");
	const context = { cwd: directory };

	const readResult = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 1, limit: 160 }] } as never, undefined, undefined, context);
	const [first, second, third] = readResult.details.read!.lines;
	const applyResult = await applyTool.execute(
		"apply",
		{
			path: "target.txt", proof_id: readResult.details.proofId,
			changes: [{ action: "insert_after", anchors: [first!.anchor], lines: `${second!.anchor}:${second!.text}\n${third!.anchor}:${third!.text}` }],
		} as never,
		undefined,
		undefined,
		context,
	);

	assert.equal(applyResult.details.disposition, "rejected");
	assert.equal(applyResult.details.error?.code, "anchor_token_in_lines");
	assert.match(applyResult.content[0]?.text ?? "", new RegExp(`Line 1 of lines begins with ${second!.anchor}:`));
	assert.equal(await readFile(target, "utf8"), original);
});

test("zero-match search keeps same-revision proof and echoes the current proof_id", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL);
	const searchTool = registeredTools.get(HLEDIT_SEARCH_ANCHORS_TOOL);
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL);
	assert.ok(readTool && searchTool && applyTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	await writeFile(target, "one\ntwo\nthree\n", "utf8");
	const context = { cwd: directory };

	const readResult = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 1, limit: 160 }] } as never, undefined, undefined, context);
	const proofId = readResult.details.proofId;
	assert.ok(proofId);
	const searchResult = await searchTool.execute("search", { path: "target.txt", pattern: "missing", literal: true } as never, undefined, undefined, context);
	assert.equal(searchResult.details.disposition, "succeeded");
	assert.equal(searchResult.details.proofId, proofId);
	assert.deepEqual(searchResult.content[0]?.text.split("\n").slice(0, 2), ["File: target.txt", `proof_id: ${proofId}`]);

	const anchor = readResult.details.read!.lines[1]!.anchor;
	const applyResult = await applyTool.execute(
		"apply",
		{ path: "target.txt", proof_id: proofId, changes: [{ action: "replace", anchors: [anchor], lines: "TWO" }] } as never,
		undefined,
		undefined,
		context,
	);
	assert.equal(applyResult.details.disposition, "succeeded", JSON.stringify(applyResult.details.error));
	assert.equal(await readFile(target, "utf8"), "one\nTWO\nthree\n");

	// 文件已变：零命中搜索带来新 revision，旧证据随之失效。
	await writeFile(target, "one\nTWO\nthree\nfour\n", "utf8");
	const staleSearch = await searchTool.execute("search", { path: "target.txt", pattern: "missing", literal: true } as never, undefined, undefined, context);
	assert.equal(staleSearch.details.proofId, undefined);
	assert.doesNotMatch(staleSearch.content[0]?.text ?? "", /^proof_id:/m);
});

test("same-epoch read proofs stay valid while externally invalidated proofs require new target evidence", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL);
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL);
	assert.ok(readTool && applyTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	await writeFile(target, "one\ntwo\nthree\n", "utf8");
	const context = { cwd: directory };

	const page1 = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 1, limit: 2 }] } as never, undefined, undefined, context);
	const page2 = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 3, limit: 1 }] } as never, undefined, undefined, context);
	assert.notEqual(page1.details.proofId, page2.details.proofId);
	const anchor = page2.details.read!.lines[0]!.anchor;
	const applyWithFirstPage = await applyTool.execute(
		"apply",
		{ path: "target.txt", proof_id: page1.details.proofId, changes: [{ action: "replace", anchors: [anchor], lines: "THREE" }] } as never,
		undefined,
		undefined,
		context,
	);
	assert.equal(applyWithFirstPage.details.disposition, "succeeded", JSON.stringify(applyWithFirstPage.details.error));
	assert.equal(await readFile(target, "utf8"), "one\ntwo\nTHREE\n");

	await writeFile(target, "one\ntwo\nTHREE\nfour\n", "utf8");
	const fresh = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 1, limit: 160 }] } as never, undefined, undefined, context);
	const expired = await applyTool.execute(
		"apply",
		{ path: "target.txt", proof_id: page1.details.proofId, changes: [{ action: "replace", anchors: [fresh.details.read!.lines[3]!.anchor], lines: "FOUR" }] } as never,
		undefined,
		undefined,
		context,
	);
	assert.equal(expired.details.error?.code, "invalid_proof_id");
	assert.match(expired.content[0]?.text ?? "", /unknown or expired/);
	assert.doesNotMatch(expired.content[0]?.text ?? "", /Use proof_id:|offset:/);
	assert.equal(await readFile(target, "utf8"), "one\ntwo\nTHREE\nfour\n");
});


test("revision snapshots support explicit continuation both live and after branch replay", async (t) => {
	for (const replay of [false, true]) {
		await t.test(replay ? "branch replay" : "live evidence", async (t) => {
			let extension = await registerExtensionForTest();
			const readTool = extension.registeredTools.get(HLEDIT_READ_ANCHORS_TOOL)!;
			let applyTool = extension.registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL)!;
			const directory = await mkdtemp(join(tmpdir(), "pi-hledit-revision-"));
			t.after(() => rm(directory, { recursive: true, force: true }));
			const target = join(directory, "target.txt");
			const lines = Array.from({ length: 11002 }, (_, index) => `line-${index + 1}`);
			await writeFile(target, lines.join("\n") + "\n");
			const context = { cwd: directory };
			const read = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 11000, limit: 1 }] } as never, undefined, undefined, context);
			const anchor = read.details.read!.lines[0]!.anchor;
			lines[0] = "external change";
			const changed = lines.join("\n") + "\n";
			await writeFile(target, changed);
			const changes = [{ action: "replace" as const, anchors: [anchor], lines: "updated target" }];
			const stale = await applyTool.execute("stale", { path: "target.txt", proof_id: read.details.proofId, changes } as never, undefined, undefined, context);
			assert.equal(stale.details.error?.code, "stale");
			assert.match(stale.content[0]!.text, /file revision changed/);
			assert.doesNotMatch(stale.content[0]!.text, /Change 1 uses a stale anchor|Before retrying, call read/);
			assert.ok(stale.details.error!.currentAnchors!.offset >= 10998);
			assert.equal(stale.details.error!.currentAnchors!.truncated, false);
			assert.equal(stale.details.error?.totalLines, 11002);
			assert.equal(stale.details.recoveredReads, undefined);
			assert.ok(stale.details.proofId);
			assert.notEqual(stale.details.proofId, read.details.proofId);
			assert.match(stale.content[0]!.text, new RegExp(`proof_id: ${stale.details.proofId}$`));
			assert.equal(await readFile(target, "utf8"), changed);
			if (replay) {
				extension = await registerExtensionForTest();
				applyTool = extension.registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL)!;
				const branch = JSON.parse(JSON.stringify([{ type: "message", message: { role: "toolResult", toolName: HLEDIT_APPLY_FILE_CHANGES_TOOL, details: stale.details } }]));
				await extension.eventListeners.get("session_start")!({ reason: "startup" } as never, { ...context, hasUI: false, sessionManager: { getBranch: () => branch } } as never);
			}
			const continuation = await applyTool.execute("continue", { path: "target.txt", proof_id: stale.details.proofId, changes } as never, undefined, undefined, context);
			assert.equal(continuation.details.disposition, "succeeded", JSON.stringify(continuation.details.error));
			lines[10999] = "updated target";
			assert.equal(await readFile(target, "utf8"), lines.join("\n") + "\n");
		});
	}
});

test("apply tool rejects a reversed anchor range with a swap instruction instead of a reread loop", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL);
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL);
	assert.ok(readTool && applyTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	await writeFile(target, "one\ntwo\nthree\n", "utf8");
	const context = { cwd: directory };

	const readResult = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 1, limit: 160 }] } as never, undefined, undefined, context);
	const first = readResult.details.read?.lines[0]?.anchor;
	const third = readResult.details.read?.lines[2]?.anchor;
	assert.ok(first && third);

	const reversed = { path: "target.txt", proof_id: readResult.details.proofId, changes: [{ action: "replace", anchors: [third, first], lines: "merged" }] };
	const applyResult = await applyTool.execute("apply", reversed as never, undefined, undefined, context);

	assert.equal(applyResult.details.disposition, "rejected");
	assert.deepEqual(applyResult.details.error, {
		code: "reversed_anchor_range",
		message: `changes[0] submitted anchors[0] ${third} below anchors[1] ${first}; swap them instead of rereading.`,
		changeNumber: 1,
	});
	const text = applyResult.content[0]?.text ?? "";
	assert.ok(text.includes(`Swap them: set anchors to ["${first}", "${third}"].`));
	// 旧行为会返回 insufficient_read_proof 并要求重读，而重读后重发会复现同一错误。
	assert.doesNotMatch(text, /Call read/);
	assert.doesNotMatch(text, /resubmit the original edit call/);
	assert.equal(await readFile(target, "utf8"), "one\ntwo\nthree\n");

	// 交换后无需重读即可成功，证明拒绝未损失已有证据。
	const fixed = await applyTool.execute(
		"apply",
		{ path: "target.txt", proof_id: readResult.details.proofId, changes: [{ action: "replace", anchors: [first, third], lines: "merged" }] } as never,
		undefined,
		undefined,
		context,
	);
	assert.equal(fixed.details.disposition, "succeeded");
	assert.equal(await readFile(target, "utf8"), "merged\n");
});
test("apply tool rejects an anchor that does not match its read proof before starting batch", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL);
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL);
	assert.ok(readTool && applyTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-stale-guard-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	const original = "one\ntwo\nthree\n";
	await writeFile(target, original, "utf8");
	const context = { cwd: directory };

	const readResult = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 2, limit: 1 }] } as never, undefined, undefined, context);
	const currentAnchor = readResult.details.read?.lines[0]?.anchor;
	assert.ok(currentAnchor);
	const staleHash = currentAnchor.slice(-3);
	const staleAnchor = `${currentAnchor.slice(0, -3)}${staleHash === "AAB" ? "AAC" : "AAB"}`;
	const applyResult = await applyTool.execute(
		"apply",
		{ path: "target.txt", proof_id: readResult.details.proofId, changes: [{ action: "replace", anchors: [staleAnchor], lines: "two\ninserted" }] } as never,
		undefined,
		undefined,
		context,
	);

	assert.equal(applyResult.details.disposition, "rejected");
	assert.equal(applyResult.details.error?.code, "insufficient_read_proof");
	assert.equal(applyResult.isError, false);
	assert.equal(applyResult.details.recoveredReads?.[0]?.lines.find((line) => line.line === 2)?.anchor, currentAnchor);
	assert.equal((applyResult.details.error as Record<string, unknown> | undefined)?.recoveredReads, undefined);
	assert.equal(applyResult.details.error?.anchorMismatchLine, 2);
	assert.ok(applyResult.content[0]!.text.startsWith(`File: target.txt\nNOT WRITTEN — changes[0].anchors[0] mismatch: ${staleAnchor}.`));
	assert.ok(applyResult.content[0]!.text.endsWith(`proof_id: ${applyResult.details.proofId}\nReview the source and resubmit the full batch with current anchors and this proof_id. No need to reread the recovered lines.`));
	assert.match(applyResult.content[0]?.text ?? "", new RegExp(`${currentAnchor}:two`));
	assert.doesNotMatch(applyResult.content[0]?.text ?? "", /Current anchor snapshot/);
	assert.equal(await readFile(target, "utf8"), original);
});

test("proof recovery stops on source-line truncation", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL);
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL);
	assert.ok(readTool && applyTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-source-truncated-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	const original = `${"x".repeat(60_000)}\n`;
	await writeFile(target, original, "utf8");
	const context = { cwd: directory };
	const read = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 1, limit: 1 }] } as never, undefined, undefined, context);
	const anchor = read.details.read?.lines[0]?.anchor;
	assert.ok(anchor);

	const apply = await applyTool.execute(
		"apply",
		{ path: "target.txt", proof_id: read.details.proofId, changes: [{ action: "replace", anchors: [anchor], lines: "short" }] } as never,
		undefined,
		undefined,
		context,
	);
	assert.equal(apply.details.disposition, "rejected");
	assert.equal(apply.details.error?.code, "source_line_truncated");
	assert.equal(apply.details.recoveredReads, undefined);
	assert.match(apply.content[0]!.text, /^File: target\.txt\n/);
	assert.equal(apply.details.proofId, undefined);
	assert.match(apply.content[0]?.text ?? "", /Do not resubmit this edit call/);
	assert.doesNotMatch(apply.content[0]?.text ?? "", /Review the displayed source.*resubmit the batch/);
	assert.equal(await readFile(target, "utf8"), original);
});

test("truncated recovery preserves its source budget and proof across session replay", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL)!;
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL)!;
	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-truncated-budget-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	const original = `top\n${"x".repeat(49 * 1024)}\n${"中🙂".repeat(16_000)}\nbottom\n`;
	await writeFile(target, original);
	const context = { cwd: directory };
	const first = await readTool.execute("first", { path: "target.txt", windows: [{ offset: 1, limit: 1 }] } as never, undefined, undefined, context);
	const last = await readTool.execute("last", { path: "target.txt", windows: [{ offset: 4, limit: 1 }] } as never, undefined, undefined, context);
	const apply = await applyTool.execute("apply", {
		path: "target.txt", proof_id: last.details.proofId,
		changes: [{ action: "replace", anchors: [first.details.read!.lines[0]!.anchor, last.details.read!.lines[0]!.anchor], lines: "replacement" }],
	} as never, undefined, undefined, context);
	assert.equal(apply.details.error?.code, "source_line_truncated");
	assert.equal(apply.details.recoveredReads?.length, 1);
	assert.deepEqual(apply.details.recoveredReads?.[0]?.lines.map((line) => line.line), [2]);
	const text = apply.content[0]!.text;
	const proofId = /^proof_id: (\S+)$/m.exec(text)?.[1];
	assert.ok(proofId);
	assert.equal(proofId, apply.details.proofId);
	assert.deepEqual(text.split("\n").filter((line) => line.startsWith("proof_id:")), [`proof_id: ${proofId}`]);
	const sourceStart = text.indexOf(formatReadMetadata(apply.details.recoveredReads![0]!, undefined, "recovery"));
	assert.ok(sourceStart >= 0);
	assert.ok(Buffer.byteLength(text.slice(sourceStart), "utf8") <= MAX_RECOVERY_TEXT_BYTES);
	assert.equal(Buffer.from(text, "utf8").toString("utf8"), text);
	assert.match(text, /Do not resubmit this edit call/);
	assert.equal(await readFile(target, "utf8"), original);

	// [喵喵喵]: 新实例先初始化空分支，再通过 session_tree 恢复，确保续编只能依赖重放的证据。
	const restored = await registerExtensionForTest();
	const restoredApply = restored.registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL)!;
	const emptyContext = { ...context, hasUI: false, sessionManager: { getBranch: () => [] } };
	await restored.eventListeners.get("session_start")!({ reason: "startup" } as never, emptyContext as never);
	const retained = apply.details.recoveredReads![0]!.lines.find((line) => line.line === 2)!;
	const continuationParams = {
		path: "target.txt", proof_id: proofId,
		changes: [{ action: "replace", anchors: [retained.anchor], lines: "short" }],
	};
	const beforeReplay = await restoredApply.execute("before-replay", continuationParams as never, undefined, undefined, emptyContext);
	assert.equal(beforeReplay.details.error?.code, "invalid_proof_id");
	assert.equal(await readFile(target, "utf8"), original);

	const branch = JSON.parse(JSON.stringify([
		{ type: "message", message: { role: "toolResult", toolName: HLEDIT_APPLY_FILE_CHANGES_TOOL, details: apply.details } },
	]));
	const restoredContext = { ...context, hasUI: false, sessionManager: { getBranch: () => branch } };
	await restored.eventListeners.get("session_tree")!({} as never, restoredContext as never);
	const continuation = await restoredApply.execute("continue", continuationParams as never, undefined, undefined, restoredContext);
	assert.equal(continuation.details.disposition, "succeeded");
	assert.notEqual(continuation.details.proofId, proofId);
	assert.equal(await readFile(target, "utf8"), original.replace("x".repeat(49 * 1024), "short"));
});

test("successive single-line edits use published proof generations and preserve lone carriage returns", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL)!;
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL)!;
	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-proof-continuation-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	await writeFile(target, "a\rb\nkeep\n");
	const context = { cwd: directory };
	const read = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 1, limit: 1 }] } as never, undefined, undefined, context);
	let anchor = read.details.read!.lines[0]!.anchor;
	let proof = read.details.proofId;
	for (const lines of ["a\rB", "a\rC"]) {
		const result = await applyTool.execute("apply", {
			path: "target.txt", proof_id: proof,
			changes: [{ action: "replace", anchors: [anchor], lines }],
		} as never, undefined, undefined, context);
		assert.equal(result.details.disposition, "succeeded", JSON.stringify(result.details.error));
		assert.equal(await readFile(target, "utf8"), `${lines}\nkeep\n`);
		anchor = result.details.updatedAnchorSpans![0]!.lines.find((line) => line.line === 1)!.anchor;
		assert.notEqual(result.details.proofId, proof);
		proof = result.details.proofId;
	}
});
test("apply without proof_id rejects before trying to recover a missing target", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL);
	assert.ok(applyTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-recovery-error-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const result = await applyTool.execute(
		"apply",
		{ path: "missing.txt", changes: [{ action: "replace", anchors: ["1#AAA"], lines: "short" }] } as never,
		undefined,
		undefined,
		{ cwd: directory },
	);
	assert.equal(result.details.disposition, "rejected");
	assert.equal(result.details.error?.code, "invalid_proof_id");
	assert.match(result.content[0]?.text ?? "", /missing proof_id/);
});

test("multi-page proof recovery completes internally before apply is retried", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL);
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL);
	assert.ok(readTool && applyTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-proof-pages-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	// 1,100 行落在补读跨度预算内，但 CLI 每页 50 KiB 的截断仍会把它拆成多页。
	await writeFile(target, `${Array.from({ length: 1_100 }, (_, index) => `line-${index + 1}`).join("\n")}\n`, "utf8");
	const context = { cwd: directory };
	const first = await readTool.execute("first", { path: "target.txt", windows: [{ offset: 1, limit: 1 }] } as never, undefined, undefined, context);
	const last = await readTool.execute("last", { path: "target.txt", windows: [{ offset: 1_100, limit: 1 }] } as never, undefined, undefined, context);
	const startAnchor = first.details.read?.lines[0]?.anchor;
	const endAnchor = last.details.read?.lines[0]?.anchor;
	assert.ok(startAnchor && endAnchor);

	const apply = await applyTool.execute(
		"apply",
		{ path: "target.txt", proof_id: last.details.proofId, changes: [{ action: "replace", anchors: [startAnchor, endAnchor], lines: "replacement" }] } as never,
		undefined,
		undefined,
		context,
	);
	assert.equal(apply.details.disposition, "rejected");
	assert.equal(apply.details.error?.code, "insufficient_read_proof");
	assert.ok((apply.details.recoveredReads?.length ?? 0) > 1);
	assert.equal(apply.details.recoveredReads?.at(-1)?.nextOffset, 1_100);
	const recoveryText = apply.content[0]?.text ?? "";
	assert.match(recoveryText, /read and recorded in \d+ page\(s\)/);
	assert.match(recoveryText, /Review the displayed source.*resubmit the batch/);
	assert.doesNotMatch(recoveryText, /Do not resubmit apply before then/);
	// 多页补读只有一个权威 proof id；逐页重复输出会让调用方抄到已经作废的那个。
	const proofIdLines = recoveryText.split("\n").filter((line) => line.startsWith("proof_id:"));
	assert.ok(apply.details.proofId);
	assert.deepEqual(proofIdLines, [`proof_id: ${apply.details.proofId}`]);
});

test("an oversized proof gap is refused without reading anything back", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL);
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL);
	assert.ok(readTool && applyTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-proof-oversized-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	const original = `${Array.from({ length: 3_000 }, (_, index) => `line-${index + 1}`).join("\n")}\n`;
	await writeFile(target, original, "utf8");
	const context = { cwd: directory };
	const first = await readTool.execute("first", { path: "target.txt", windows: [{ offset: 1, limit: 1 }] } as never, undefined, undefined, context);
	const last = await readTool.execute("last", { path: "target.txt", windows: [{ offset: 3_000, limit: 1 }] } as never, undefined, undefined, context);
	const startAnchor = first.details.read?.lines[0]?.anchor;
	const endAnchor = last.details.read?.lines[0]?.anchor;
	assert.ok(startAnchor && endAnchor);

	const apply = await applyTool.execute(
		"apply",
		{ path: "target.txt", proof_id: last.details.proofId, changes: [{ action: "replace", anchors: [startAnchor, endAnchor], lines: "replacement" }] } as never,
		undefined,
		undefined,
		context,
	);
	assert.equal(apply.details.disposition, "rejected");
	assert.equal(apply.details.error?.code, "proof_recovery_budget_exceeded");
	assert.equal(apply.details.recoveredReads, undefined);
	const text = apply.content[0]?.text ?? "";
	assert.match(text, /spans 2998 lines, above the 1200-line automatic recovery budget/);
	assert.match(text, /No recovery read was started/);
	assert.match(text, /Call read\(\{ path: "target\.txt", offset: \d+, limit: \d+ \}\)/);
	assert.match(text, /current anchors and the latest proof_id/);
	assert.match(text, /narrow the replace range in anchors/);
	// 关键：拒绝的正文里不得夹带任何源码行，否则预算就白设了。
	assert.doesNotMatch(text, /^\d+#[A-Za-z0-9_-]{3}:/m);
	assert.equal(await readFile(target, "utf8"), original);
});

test("proof recovery stops at its byte budget and keeps the pages it already read", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL);
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL);
	assert.ok(applyTool && readTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-proof-budget-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	// 行数在跨度预算内，但每行 200 字节让 CLI 每页只能装下约 190 行，正文字节先触顶。
	const original = `${Array.from({ length: 1_200 }, (_, index) => `${index + 1}-${"x".repeat(200)}`).join("\n")}\n`;
	await writeFile(target, original, "utf8");
	const context = { cwd: directory };
	const first = await readTool.execute("first", { path: "target.txt", windows: [{ offset: 1, limit: 1 }] } as never, undefined, undefined, context);
	const last = await readTool.execute("last", { path: "target.txt", windows: [{ offset: 1_200, limit: 1 }] } as never, undefined, undefined, context);
	const startAnchor = first.details.read?.lines[0]?.anchor;
	const endAnchor = last.details.read?.lines[0]?.anchor;
	assert.ok(startAnchor && endAnchor);

	const apply = await applyTool.execute(
		"apply",
		{ path: "target.txt", proof_id: last.details.proofId, changes: [{ action: "replace", anchors: [startAnchor, endAnchor], lines: "replacement" }] } as never,
		undefined,
		undefined,
		context,
	);
	assert.equal(apply.details.disposition, "rejected");
	assert.equal(apply.details.error?.code, "proof_recovery_budget_exceeded");
	const pageCount = apply.details.recoveredReads?.length ?? 0;
	assert.ok(pageCount > 0 && pageCount <= 4);
	const renderedRecoveryBytes = (apply.details.recoveredReads ?? [])
		.map((read) => formatReadMetadata(read, undefined, "recovery"))
		.join("\n");
	assert.ok(
		Buffer.byteLength(renderedRecoveryBytes, "utf8") <= MAX_RECOVERY_TEXT_BYTES,
		`recovered source must stay within ${MAX_RECOVERY_TEXT_BYTES}-byte budget`,
	);
	assert.match(apply.content[0]?.text ?? "", /Automatic recovery stopped at its text budget/);
	assert.match(apply.content[0]?.text ?? "", /retained page\(s\) are recorded below; recovery is incomplete/);
	assert.ok(apply.details.proofId);
	assert.equal(/^proof_id: (\S+)$/m.exec(apply.content[0]?.text ?? "")?.[1], apply.details.proofId);
	assert.match(apply.content[0]?.text ?? "", /current anchors and the latest proof_id/);
	assert.equal(await readFile(target, "utf8"), original);
});

test("a failed recovery read surfaces the read error instead of a proof gap", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL);
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL);
	assert.ok(readTool && applyTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-recovery-read-failed-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	await writeFile(target, "one\ntwo\nthree\nfour\nfive\n", "utf8");
	const context = { cwd: directory };
	const read = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 1, limit: 2 }] } as never, undefined, undefined, context);
	const startAnchor = read.details.read?.lines[0]?.anchor;
	assert.ok(startAnchor);

	// 证据只覆盖 1-2 行；补读 3-5 行时目标已经不在了。
	await rm(target);
	const apply = await applyTool.execute(
		"apply",
		{ path: "target.txt", proof_id: read.details.proofId, changes: [{ action: "replace", anchors: [startAnchor, "5#AAA"], lines: "replacement" }] } as never,
		undefined,
		undefined,
		context,
	);
	assert.equal(apply.details.disposition, "rejected");
	assert.equal(apply.details.error?.code, "proof_recovery_read_failed");
	assert.equal(apply.details.recoveryReadError?.disposition, "rejected");
	assert.equal(apply.details.recoveryReadError?.error?.code, "io");
	assert.match(apply.content[0]?.text ?? "", /Resolve the read error below before resubmitting/);
	assert.match(apply.content[0]!.text, /Relocate the target and obtain fresh anchors/);
	const missingRead = await registeredTools.get("read")!.execute("missing", { path: target } as never, undefined, undefined, context);
	for (const result of [
		apply,
		missingRead,
		await readTool.execute("missing", { path: target, windows: [{ offset: 1, limit: 1 }, { offset: 3, limit: 1 }] } as never, undefined, undefined, context),
		await registeredTools.get(HLEDIT_SEARCH_ANCHORS_TOOL)!.execute("missing", { path: target, pattern: "one" } as never, undefined, undefined, context),
	]) {
		assert.equal(result.isError, true);
		assert.equal((result.details.recoveryReadError ?? result.details).error?.ioKind, "not_found");
		const text = result.content[0]!.text;
		assert.ok(text.includes(`Path: ${JSON.stringify(result === apply ? "target.txt" : target)}`));
		assert.match(text, /List the parent directory or search for the file name.*do not repeat the same missing path/);
		assert.doesNotMatch(text, /Remaining read windows|Call read\(/i);
	}
	assert.equal(missingRead.details.evidenceVersion, 2);
	const files = { read: new Set([target]), edited: new Set<string>() };
	recordAnchoredFileOperations([
		{ role: "assistant", content: [{ type: "toolCall", id: "missing-read", name: "read", arguments: { path: target } }] },
		{ role: "toolResult", toolCallId: "missing-read", toolName: "read", details: missingRead.details },
	], files);
	assert.deepEqual([...files.read], []);
});

test("multi-page proof continuation completes without rereading the payload", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL);
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL);
	assert.ok(readTool && applyTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-proof-pages-complete-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	await writeFile(target, `${Array.from({ length: 1_100 }, (_, index) => `line-${index + 1}`).join("\n")}\n`, "utf8");
	const context = { cwd: directory };
	const first = await readTool.execute("first", { path: "target.txt", windows: [{ offset: 1, limit: 1 }] } as never, undefined, undefined, context);
	const last = await readTool.execute("last", { path: "target.txt", windows: [{ offset: 1_100, limit: 1 }] } as never, undefined, undefined, context);
	const startAnchor = first.details.read?.lines[0]?.anchor;
	const endAnchor = last.details.read?.lines[0]?.anchor;
	assert.ok(startAnchor && endAnchor);
	const params = { path: "target.txt", proof_id: last.details.proofId, changes: [{ action: "replace", anchors: [startAnchor, endAnchor], lines: "replacement" }] };
	const initial = await applyTool.execute("apply-1", params as never, undefined, undefined, context);
	assert.equal(initial.details.disposition, "rejected");
	assert.ok((initial.details.recoveredReads?.length ?? 0) > 1);
	const proofId = initial.details.proofId;
	assert.ok(proofId);
	const final = await applyTool.execute("apply-2", { ...params, proof_id: proofId } as never, undefined, undefined, context);
	assert.equal(final.details.disposition, "succeeded");
	assert.equal(await readFile(target, "utf8"), "replacement\n");
});

test("apply tool preserves unselected lines between an expansion and a separate delete", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL);
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL);
	assert.ok(readTool && applyTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-disjoint-ranges-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	const original = "one\ntwo\nthree\nfour\nfive\nsix\n";
	await writeFile(target, original, "utf8");
	const context = { cwd: directory };

	const readResult = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 2, limit: 5 }] } as never, undefined, undefined, context);
	const anchors = readResult.details.read?.lines.map((line) => line.anchor);
	assert.equal(anchors?.length, 5);
	const replacementAnchor = anchors![0]!;
	const deleteAnchor = anchors![2]!;
	const deleteEndAnchor = anchors![4]!;
	const applyResult = await applyTool.execute(
		"apply",
		{
			path: "target.txt",
			proof_id: readResult.details.proofId,
			changes: [
				{ action: "replace", anchors: [replacementAnchor], lines: "two\nreplacement" },
				{ action: "replace", anchors: [deleteAnchor, deleteEndAnchor], lines: "" },
			],
		} as never,
		undefined,
		undefined,
		context,
	);

	assert.equal(applyResult.details.disposition, "succeeded");
	assert.deepEqual(applyResult.details.editDeltas, [
		{ oldStart: 2, oldEnd: 2, delta: 1 },
		{ oldStart: 4, oldEnd: 6, delta: -3 },
	]);
	assert.equal(await readFile(target, "utf8"), "one\ntwo\nreplacement\nthree\n");
});


// [喵喵喵]: Phase 3 起 CLI 逐行保留 terminator：混合行尾文件只改目标行，
// 未触及行的行尾字节保持原样，不再整文件归一化，也不再返回 mixed warning (2026-07-25)
test("apply tool preserves untouched terminators in a mixed line ending file", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL);
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL);
	assert.ok(readTool && applyTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-mixed-eol-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	await writeFile(target, "a\r\nb\nc\r\nd\n", "utf8");
	const context = { cwd: directory };

	const read = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 1, limit: 160 }] } as never, undefined, undefined, context);
	assert.equal(read.details.disposition, "succeeded");
	const anchor = read.details.read?.lines.find((line) => line.text === "b")?.anchor;
	assert.ok(anchor);

	const result = await applyTool.execute(
		"apply",
		{ path: "target.txt", proof_id: read.details.proofId, changes: [{ action: "replace", anchors: [anchor], lines: "B" }] } as never,
		undefined,
		undefined,
		context,
	);
	assert.equal(result.details.disposition, "succeeded");
	assert.doesNotMatch(result.content[0]?.text ?? "", /line endings|Warnings:/);
	assert.equal(result.details.warnings, undefined);
	assert.equal(await readFile(target, "utf8"), "a\r\nB\nc\r\nd\n");
});

// [喵喵喵]: Phase 2.1/2.2 回归——evidence 更新在 mutation queue 内完成且只应用一次；
// 排队的同文件后续调用必须立即看到前一项的重映射结果 (2026-07-25)
test("queued same-file apply sees the previous apply's remapped evidence", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL);
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL);
	assert.ok(readTool && applyTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-queue-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	await writeFile(target, "one\ntwo\nthree\nfour\n", "utf8");
	const context = { cwd: directory };

	const read = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 1, limit: 160 }] } as never, undefined, undefined, context);
	assert.equal(read.details.disposition, "succeeded");
	const anchorAt = (line: number) => {
		const anchor = read.details.read?.lines.find((entry) => entry.line === line)?.anchor;
		assert.ok(anchor);
		return anchor;
	};

	// 先发起 insert（会把第 3 行平移到第 4 行），随后在其 CLI 仍在运行时排队第二个 apply。
	const insertPromise = applyTool.execute(
		"apply-insert",
		{ path: "target.txt", proof_id: read.details.proofId, changes: [{ action: "insert_after", anchors: [anchorAt(1)], lines: "inserted" }] } as never,
		undefined,
		undefined,
		context,
	);
	// 两个 macrotask 保证 insert 先注册进 mutation queue，但远不足以让其 CLI 进程完成。
	await new Promise((resolveTick) => setImmediate(resolveTick));
	await new Promise((resolveTick) => setImmediate(resolveTick));
	const staleAnchor = anchorAt(3);
	const replacePromise = applyTool.execute(
		"apply-replace",
		{ path: "target.txt", proof_id: read.details.proofId, changes: [{ action: "replace", anchors: [staleAnchor], lines: "THREE" }] } as never,
		undefined,
		undefined,
		context,
	);
	const [insertResult, replaceResult] = await Promise.all([insertPromise, replacePromise]);

	assert.equal(insertResult.details.disposition, "succeeded");
	assert.equal(replaceResult.details.disposition, "succeeded");
	const resolvedAnchors = replaceResult.details.resolvedAnchors as Array<{ requested: string; current: string }>;
	assert.deepEqual(resolvedAnchors.map((rename) => rename.requested), [staleAnchor]);
	assert.match(resolvedAnchors[0]?.current ?? "", /^4#/);
	assert.equal(await readFile(target, "utf8"), "one\ninserted\ntwo\nTHREE\nfour\n");
});


test("path aliases share the canonical apply queue", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL);
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL);
	assert.ok(readTool && applyTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-alias-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	const alias = join(directory, "alias.txt");
	await writeFile(target, "one\ntwo\nthree\n", "utf8");
	try {
		await symlink(target, alias, "file");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "EPERM" || code === "EACCES" || code === "ENOTSUP") {
			t.skip(`symlink unavailable: ${code}`);
			return;
		}
		throw error;
	}
	const context = { cwd: directory };
	const read = await readTool.execute("read-alias", { path: "alias.txt", windows: [{ offset: 1, limit: 160 }] } as never, undefined, undefined, context);
	assert.equal(read.details.disposition, "succeeded");
	const anchorAt = (line: number) => {
		const anchor = read.details.read?.lines.find((entry) => entry.line === line)?.anchor;
		assert.ok(anchor);
		return anchor;
	};

	const insertPromise = applyTool.execute(
		"apply-target",
		{ path: "target.txt", proof_id: read.details.proofId, changes: [{ action: "insert_after", anchors: [anchorAt(1)], lines: "inserted" }] } as never,
		undefined,
		undefined,
		context,
	);
	const staleAnchor = anchorAt(3);
	const replacePromise = applyTool.execute(
		"apply-alias",
		{ path: "alias.txt", proof_id: read.details.proofId, changes: [{ action: "replace", anchors: [staleAnchor], lines: "THREE" }] } as never,
		undefined,
		undefined,
		context,
	);
	const [insertResult, replaceResult] = await Promise.all([insertPromise, replacePromise]);

	assert.equal(insertResult.details.disposition, "succeeded");
	assert.equal(replaceResult.details.disposition, "succeeded");
	// [喵喵喵]: realpath 的完成顺序不保证发起顺序；proof 链必须证明别名提交在同一队列串行发布。
	const insertFirst = insertResult.details.baseProofId === read.details.proofId;
	const [firstResult, secondResult] = insertFirst ? [insertResult, replaceResult] : [replaceResult, insertResult];
	assert.equal(firstResult.details.baseProofId, read.details.proofId);
	assert.equal(secondResult.details.baseProofId, firstResult.details.proofId);
	assert.deepEqual(replaceResult.details.resolvedAnchors?.map((rename) => rename.requested) ?? [], insertFirst ? [staleAnchor] : []);
	if (insertFirst) assert.match(replaceResult.details.resolvedAnchors?.[0]?.current ?? "", /^4#/);
	assert.equal(await readFile(target, "utf8"), "one\ninserted\ntwo\nTHREE\n");
});

test("identical inserted and surviving lines remain distinct under their original proof generations", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL);
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL);
	assert.ok(readTool && applyTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-reused-token-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	await writeFile(target, "before\nneedle\nafter\n", "utf8");
	const context = { cwd: directory };

	const initialRead = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 1, limit: 160 }] } as never, undefined, undefined, context);
	const oldAnchor = initialRead.details.read?.lines.find((line) => line.line === 2)?.anchor;
	assert.ok(oldAnchor);
	const inserted = await applyTool.execute(
		"insert-identical",
		{ path: "target.txt", proof_id: initialRead.details.proofId, changes: [{ action: "insert_before", anchors: [oldAnchor], lines: "needle" }] } as never,
		undefined,
		undefined,
		context,
	);
	assert.equal(inserted.details.disposition, "succeeded");
	assert.equal(await readFile(target, "utf8"), "before\nneedle\nneedle\nafter\n");

	const originalEdit = await applyTool.execute(
		"edit-original-target",
		{ path: "target.txt", proof_id: initialRead.details.proofId, changes: [{ action: "replace", anchors: [oldAnchor], lines: "CHANGED" }] } as never,
		undefined, undefined, context,
	);
	assert.equal(originalEdit.details.disposition, "succeeded");
	assert.match(originalEdit.details.resolvedAnchors![0]!.current, /^3#/);
	assert.equal(await readFile(target, "utf8"), "before\nneedle\nCHANGED\nafter\n");

	const currentEdit = await applyTool.execute(
		"edit-current-line",
		{ path: "target.txt", proof_id: inserted.details.proofId, changes: [{ action: "replace", anchors: [oldAnchor], lines: "CHANGED" }] } as never,
		undefined,
		undefined,
		context,
	);
	assert.equal(currentEdit.details.disposition, "succeeded");
	assert.equal(await readFile(target, "utf8"), "before\nCHANGED\nCHANGED\nafter\n");
});


test("consumed historical targets stay rejected even after rereading a shifted duplicate", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL);
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL);
	assert.ok(readTool && applyTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-consumed-token-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	await writeFile(target, "before\nneedle\nneedle\nafter\n", "utf8");
	const context = { cwd: directory };

	const initialRead = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 1, limit: 160 }] } as never, undefined, undefined, context);
	const consumedAnchor = initialRead.details.read?.lines.find((line) => line.line === 2)?.anchor;
	assert.ok(consumedAnchor);
	const deleted = await applyTool.execute(
		"delete-first-duplicate",
		{ path: "target.txt", proof_id: initialRead.details.proofId, changes: [{ action: "replace", anchors: [consumedAnchor], lines: "" }] } as never,
		undefined,
		undefined,
		context,
	);
	assert.equal(deleted.details.disposition, "succeeded");
	assert.equal(await readFile(target, "utf8"), "before\nneedle\nafter\n");

	const ambiguous = await applyTool.execute(
		"reuse-consumed-anchor",
		{ path: "target.txt", proof_id: initialRead.details.proofId, changes: [{ action: "replace", anchors: [consumedAnchor], lines: "CHANGED" }] } as never,
		undefined,
		undefined,
		context,
	);
	assert.equal(ambiguous.details.disposition, "rejected");
	assert.equal(ambiguous.details.error?.code, "target_consumed");
	assert.equal(await readFile(target, "utf8"), "before\nneedle\nafter\n");

	const explicitRead = await readTool.execute("read-current", { path: "target.txt", windows: [{ offset: 2, limit: 1 }] } as never, undefined, undefined, context);
	assert.equal(explicitRead.details.read?.lines[0]?.anchor, consumedAnchor);
	const stillConsumed = await applyTool.execute("old-after-reread", { path: "target.txt", proof_id: initialRead.details.proofId, changes: [{ action: "replace", anchors: [consumedAnchor], lines: "" }] } as never, undefined, undefined, context);
	assert.equal(stillConsumed.details.error?.code, "target_consumed");
	assert.equal(await readFile(target, "utf8"), "before\nneedle\nafter\n");
	const currentEdit = await applyTool.execute(
		"edit-current-duplicate",
		{ path: "target.txt", proof_id: explicitRead.details.proofId, changes: [{ action: "replace", anchors: [consumedAnchor], lines: "CHANGED" }] } as never,
		undefined,
		undefined,
		context,
	);
	assert.equal(currentEdit.details.disposition, "succeeded");
	assert.equal(await readFile(target, "utf8"), "before\nCHANGED\nafter\n");
});

// [喵喵喵]: Phase 2.3 回归——session_before_compact 从结构化 tool result 补充
// readFiles/modifiedFiles；零写入拒绝不得记为已修改 (2026-07-25)
test("session_before_compact records anchored file operations from structured results", async () => {
	const { eventListeners } = await registerExtensionForTest();
	const compactListener = eventListeners.get("session_before_compact");
	assert.ok(compactListener, "extension must register a session_before_compact listener");

	const fileOps = { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() };
	let callId = 0;
	const toolResult = (toolName: string, details: Record<string, unknown>) => ({
		role: "toolResult",
		toolCallId: `call-${++callId}`,
		toolName,
		content: [],
		details: { ...details, evidenceVersion: 2 },
		isError: false,
		timestamp: 0,
	});
	compactListener(
		{
			type: "session_before_compact",
			preparation: {
				messagesToSummarize: [
					toolResult(HLEDIT_READ_ANCHORS_TOOL, { disposition: "succeeded", path: "src/read-only.ts" }),
					toolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, { disposition: "succeeded", contentChanged: true, path: "src/edited.ts" }),
					toolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, { disposition: "succeeded", contentChanged: false, path: "src/noop.ts" }),
					toolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, { disposition: "rejected", path: "src/rejected.ts" }),
					toolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, { disposition: "unavailable", path: "src/unavailable.ts" }),
					toolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, {
						disposition: "rejected",
						path: "src/recovered-read.ts",
						error: { code: "insufficient_read_proof", message: "read recovered" },
						recoveredReads: [{
							path: "src/recovered-read.ts",
							revision: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
							requested: { offset: 1, limit: 1 },
							actual: { firstLine: 1, lastLine: 1, lineCount: 1, totalLines: 2 },
							lines: [{ line: 1, anchor: "1#AAA", text: "read", textTruncated: false }],
							truncated: true,
							nextOffset: 2,
							textTruncated: false,
							eof: false,
						}],
					}),
					toolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, {
						disposition: "rejected",
						path: "src/malformed-recovery.ts",
						error: { code: "insufficient_read_proof", message: "malformed" },
						recoveredReads: [{}],
					}),
					{ role: "assistant", content: [] },
				],
				turnPrefixMessages: [
					toolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, { disposition: "outcome_unknown", path: "src/maybe-modified.ts" }),
				],
				fileOps,
			},
		} as never,
		{ cwd: process.cwd(), sessionManager: { getBranch: () => [] } } as never,
	);

	assert.deepEqual([...fileOps.read].sort(), ["src/noop.ts", "src/read-only.ts", "src/recovered-read.ts"]);
	assert.equal(fileOps.read.has("src/malformed-recovery.ts"), false);
	assert.deepEqual([...fileOps.edited].sort(), ["src/edited.ts", "src/maybe-modified.ts"]);
	assert.deepEqual([...fileOps.written], []);
});

test("compaction corrects only matched hash calls and preserves independent file history", () => {
	const call = (id: string, name: string, path: string) => ({ type: "toolCall", id, name, arguments: { path } });
	const result = (id: string, path: string, disposition: string, contentChanged?: boolean) => ({
		role: "toolResult", toolCallId: id, toolName: "edit",
		details: { evidenceVersion: 2, path, disposition, contentChanged },
	});
	const files = { read: new Set(["@@target.txt"]), written: new Set(["written.txt"]), edited: new Set([
		"rejected.txt", "noop.txt", "shared.txt", "previous.txt", "native.txt", "nested.txt", "pending.txt", "written.txt", "unknown.txt",
	]) };
	const messages = [
		{ role: "assistant", content: [
			call("read", "read", "@@target.txt"),
			...Array.from(files.edited, (path) => call(path, "edit", path)),
			call("native", "edit", "native.txt"), call("success", "edit", "shared.txt"),
		] },
		{ role: "toolResult", toolCallId: "read", toolName: "read", details: { evidenceVersion: 2, disposition: "succeeded", path: "@target.txt" } },
		{ ...result("old-edit", "old-edit.txt", "succeeded", true), toolName: "hledit_apply_file_changes" },
		{ ...result("old-read", "old-read.txt", "succeeded"), toolName: "hledit_read_anchors" },
		{ role: "toolResult", toolName: "read_windows", details: { disposition: "succeeded", path: "unversioned.txt" } },
		{ role: "toolResult", toolName: "hledit_search_anchors", details: { evidenceVersion: 1, disposition: "succeeded", path: "v1.txt" } },
		...Array.from(files.edited).filter((path) => path !== "pending.txt").map((path) =>
			result(path, path, path === "noop.txt" ? "succeeded" : path === "unknown.txt" ? "outcome_unknown" : "rejected", path === "noop.txt" ? false : undefined)),
		{ role: "toolResult", toolCallId: "native", toolName: "edit", details: { diff: "native" } },
		{ role: "toolResult", toolName: "codemode", nestedCalls: { calls: [{ name: "edit", arguments: { path: "nested.txt" } }] } },
		result("success", "shared.txt", "succeeded", true),
	];
	recordAnchoredFileOperations(messages, files, { modifiedFiles: ["previous.txt"] });
	assert.deepEqual([...files.read].sort(), ["@target.txt", "noop.txt"]);
	assert.deepEqual([...files.edited].sort(), ["native.txt", "nested.txt", "pending.txt", "previous.txt", "shared.txt", "unknown.txt"]);
	assert.deepEqual([...files.written], ["written.txt"]);
});

// [喵喵喵]: Phase 4 回归——成功结果携带提交绑定的结构化 changePreview，
// 不再保存等价的全文件 diff/patch，也不再前后读取完整文件 (2026-07-25)
test("apply tool attaches a commit-bound change preview instead of a full-file diff", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL);
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL);
	assert.ok(readTool && applyTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-preview-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	await writeFile(target, "one\ntwo\nthree\nfour\nfive\nsix\n", "utf8");
	const context = { cwd: directory };

	const read = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 1, limit: 160 }] } as never, undefined, undefined, context);
	assert.equal(read.details.disposition, "succeeded");
	const anchorAt = (line: number) => {
		const anchor = read.details.read?.lines.find((entry) => entry.line === line)?.anchor;
		assert.ok(anchor);
		return anchor;
	};

	const result = await applyTool.execute(
		"apply",
		{
			path: "target.txt",
			proof_id: read.details.proofId,
			changes: [
				{ action: "replace", anchors: [anchorAt(2)], lines: "TWO\nTWO2" },
				{ action: "replace", anchors: [anchorAt(5)], lines: "" },
				{ action: "insert_after", anchors: [anchorAt(4)], lines: "N" },
			],
		} as never,
		undefined,
		undefined,
		context,
	);

	assert.equal(result.details.disposition, "succeeded");
	assert.deepEqual(result.details.changePreview, {
		truncated: false,
		lines: [
			{ kind: "remove", oldLine: 2, text: "two", changeIndex: 0 },
			{ kind: "add", newLine: 2, text: "TWO", changeIndex: 0 },
			{ kind: "add", newLine: 3, text: "TWO2", changeIndex: 0 },
			{ kind: "add", newLine: 6, text: "N", changeIndex: 2 },
			{ kind: "remove", oldLine: 5, text: "five", changeIndex: 1 },
		],
	});
	assert.equal("diff" in result.details, false);
	assert.equal("patch" in result.details, false);
	assert.equal("previewError" in result.details, false);
	assert.equal(await readFile(target, "utf8"), "one\nTWO\nTWO2\nthree\nfour\nN\nsix\n");
});

test("no-op apply carries an empty commit-bound preview", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL);
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL);
	assert.ok(readTool && applyTool);

	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-extension-preview-noop-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	await writeFile(target, "one\ntwo\nthree\n", "utf8");
	const context = { cwd: directory };

	const read = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 1, limit: 160 }] } as never, undefined, undefined, context);
	const anchor = read.details.read?.lines.find((entry) => entry.line === 2)?.anchor;
	assert.ok(anchor);

	const noop = await applyTool.execute(
		"apply",
		{ path: "target.txt", proof_id: read.details.proofId, changes: [{ action: "replace", anchors: [anchor], lines: "two" }] } as never,
		undefined,
		undefined,
		context,
	);
	assert.equal(noop.details.disposition, "succeeded");
	assert.equal(noop.details.contentChanged, false);
	assert.deepEqual(noop.details.changePreview, { lines: [], truncated: false });
});


test("text boundary edits return anchors usable without an intervening read", async (t) => {
	for (const fixture of [
		{ name: "blank replacement", source: "old", text: "", insert: false, expected: "\n" },
		{ name: "blank append", source: "old", text: "", insert: true, expected: "old\n\n" },
		{ name: "trailing CR", source: "old\nkeep\n", text: "new\r", insert: false, expected: "new\r\r\nkeep\n" },
		{ name: "BOM and literal FEFF", source: "\uFEFFold", text: "\uFEFFnew", insert: false, expected: "\uFEFF\uFEFFnew" },
	]) {
		await t.test(fixture.name, async (t) => {
			const { registeredTools } = await registerExtensionForTest();
			const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL)!;
			const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL)!;
			const directory = await mkdtemp(join(tmpdir(), "pi-hledit-text-boundary-"));
			t.after(() => rm(directory, { recursive: true, force: true }));
			const target = join(directory, "target.txt");
			await writeFile(target, fixture.source, "utf8");
			const context = { cwd: directory };
			const read = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 1, limit: 160 }] } as never, undefined, undefined, context);
			const anchor = read.details.read!.lines[0]!.anchor;
			const lines = fixture.text === "" ? "\n" : fixture.text;
			const changes = fixture.insert
				? [{ action: "insert_after" as const, anchors: [anchor], lines }]
				: [{ action: "replace" as const, anchors: [anchor], lines }];
			const applied = await applyTool.execute("apply", {
				path: "target.txt", proof_id: read.details.proofId, changes,
			} as never, undefined, undefined, context);
			assert.equal(applied.details.disposition, "succeeded", applied.content[0]?.text);
			assert.equal(await readFile(target, "utf8"), fixture.expected);
			const updated = applied.details.updatedAnchorSpans![0]!.lines[0]!;
			assert.equal(updated.text, fixture.text);
			assert.ok(applied.details.proofId);
			const next = await applyTool.execute("continue", {
				path: "target.txt", proof_id: applied.details.proofId,
				changes: [{ action: "replace", anchors: [updated.anchor], lines: "verified" }],
			} as never, undefined, undefined, context);
			assert.equal(next.details.disposition, "succeeded", next.content[0]?.text);
			const reread = await readTool.execute("verify", { path: "target.txt", windows: [{ offset: 1, limit: 160 }] } as never, undefined, undefined, context);
			assert.equal(reread.details.read!.lines[updated.line - 1]!.text, "verified");
		});
	}
});

test("text boundary rejections preserve the file and provide input-specific guidance", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL)!;
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL)!;
	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-text-rejection-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	await writeFile(target, "old\nkeep\n", "utf8");
	const context = { cwd: directory };
	const read = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 1, limit: 160 }] } as never, undefined, undefined, context);
	const first = read.details.read!.lines[0]!.anchor;
	const second = read.details.read!.lines[1]!.anchor;
	const nul = await applyTool.execute("nul", {
		path: "target.txt", proof_id: read.details.proofId, changes: [
			{ action: "replace", anchors: [first], lines: "changed" },
			{ action: "replace", anchors: [second], lines: "new\u0000text" },
		],
	} as never, undefined, undefined, context);
	assert.equal(nul.details.disposition, "rejected");
	assert.match(nul.content[0]?.text ?? "", /changes\[1\] contains a NUL character/);
	assert.equal(await readFile(target, "utf8"), "old\nkeep\n");
	const bom = await applyTool.execute("bom", {
		path: "target.txt", proof_id: read.details.proofId,
		changes: [{ action: "replace", anchors: [first], lines: "\uFEFFnew" }],
	} as never, undefined, undefined, context);
	assert.equal(bom.details.disposition, "rejected");
	assert.match(bom.content[0]?.text ?? "", /reinterpret leading U\+FEFF text as a UTF-8 BOM/);
	assert.equal(await readFile(target, "utf8"), "old\nkeep\n");
});

// [喵喵喵]: 真实多窗口读取的端到端证据链；确定超行数时 CLI 提前拒绝，不再输出必须重读的正文。
test("read tool merges multi-window reads into one proof and rejects oversized merges without dumping source text", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL)!;
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL)!;
	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-multiwindow-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	await writeFile(target, Array.from({ length: 2500 }, (_, index) => `line ${index + 1}`).join("\n") + "\n", "utf8");
	const context = { cwd: directory };

	const read = (windows: { offset: number; limit: number }[]) => readTool.execute("read", { path: "target.txt", windows } as never, undefined, undefined, context);
	const beyond = { offset: 2501, limit: 1 };
	const merged = await read([{ offset: 10, limit: 5 }, beyond, { offset: 100, limit: 3 }]);
	assert.equal(merged.details.disposition, "succeeded");
	const mergedText = merged.content[0]?.text ?? "";
	assert.deepEqual(mergedText.split("\n").slice(0, 2), ["File: target.txt", `proof_id: ${merged.details.proofId}`]);
	assert.match(mergedText, /-- windows 1: 10-14 --/);
	assert.match(mergedText, /-- windows 3: 100-102 --/);
	assert.match(mergedText, /window 2 starts at 2501, beyond EOF \(2500 lines\); skipped/);
	const lineTwelve = /^(12#[A-Za-z0-9_-]{3}):line 12$/m.exec(mergedText)?.[1];
	const lineHundredOne = /^(101#[A-Za-z0-9_-]{3}):line 101$/m.exec(mergedText)?.[1];
	assert.ok(lineTwelve && lineHundredOne);

	const outside = await read([beyond, { offset: 3000, limit: 10 }]);
	assert.equal(outside.details.error?.code, "range");
	assert.equal(outside.details.error?.requestedOffset, 2501);
	assert.equal(outside.details.error?.totalLines, 2500);
	assert.equal(outside.details.proofId, undefined);
	const invalid = await read([{ offset: 1, limit: 1 }, { ...beyond, limit: 0 }]);
	assert.equal(invalid.details.error?.code, "invalid");
	const oversized = await read([{ offset: 1, limit: 1200 }, { offset: 1300, limit: 1200 }]);
	assert.equal(oversized.details.disposition, "rejected");
	const oversizedText = oversized.content[0]?.text ?? "";
	assert.match(oversizedText, /^Merged windows require 2400 lines; shared limit is 2000\. No source text or proof was returned\./);
	assert.doesNotMatch(oversizedText, /line 1\d{3}/);

	// [喵喵喵]: 被拒绝的超限读取不破坏既有证据，两个窗口的行都可直接续编。
	const applyResult = await applyTool.execute("apply", {
		path: "target.txt", proof_id: merged.details.proofId,
		changes: [
			{ action: "replace", anchors: [lineTwelve], lines: "edited twelve" },
			{ action: "replace", anchors: [lineHundredOne], lines: "edited one-oh-one" },
		],
	} as never, undefined, undefined, context);
	assert.equal(applyResult.details.disposition, "succeeded");
	const applied = await readFile(target, "utf8");
	assert.match(applied, /edited twelve/);
	assert.match(applied, /edited one-oh-one/);
});

// [喵喵喵]: 混合回执的授权边界——完整且逐行核对的 span 保持紧凑可续编，截断 span 只登记已显示行。
test("apply keeps verified spans compact while a truncated span falls back to a bounded body", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const readTool = registeredTools.get(HLEDIT_READ_ANCHORS_TOOL)!;
	const applyTool = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL)!;
	const directory = await mkdtemp(join(tmpdir(), "pi-hledit-mixed-span-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const target = join(directory, "target.txt");
	await writeFile(target, Array.from({ length: 10 }, (_, index) => `orig ${index + 1}`).join("\n") + "\n", "utf8");
	const context = { cwd: directory };

	const read = await readTool.execute("read", { path: "target.txt", windows: [{ offset: 1, limit: 10 }] } as never, undefined, undefined, context);
	const smallAnchor = read.details.read!.lines[1]!.anchor;
	const bulkAnchor = read.details.read!.lines[7]!.anchor;
	assert.ok(smallAnchor && bulkAnchor);

	const bulkLines = Array.from({ length: 500 }, (_, index) => `bulk ${index + 1}`).join("\n");
	const mixed = await applyTool.execute("apply", {
		path: "target.txt", proof_id: read.details.proofId,
		changes: [
			{ action: "replace", anchors: [smallAnchor], lines: "small a\nsmall b" },
			{ action: "replace", anchors: [bulkAnchor], lines: bulkLines },
		],
	} as never, undefined, undefined, context);
	assert.equal(mixed.details.disposition, "succeeded");
	const mixedText = mixed.content[0]?.text ?? "";
	assert.match(mixedText, /- changes\[0\]\.anchors: \["\d+#[A-Za-z0-9_-]{3}","\d+#[A-Za-z0-9_-]{3}"\] \(2 lines\)/);
	assert.doesNotMatch(mixedText, /- changes\[1\]\.anchors: /);
	assert.match(mixedText, /Updated anchors above are incomplete; read any missing or text-truncated target lines before editing them\./);
	assert.equal((mixedText.match(/:bulk \d+/g) ?? []).length, 80);
	assert.doesNotMatch(mixedText, /:bulk 500/);

	const compactAnchor = /- changes\[0\]\.anchors: \["(\d+#[A-Za-z0-9_-]{3})",/.exec(mixedText)?.[1];
	const shownBulkAnchor = /^(\d+#[A-Za-z0-9_-]{3}):bulk 1$/m.exec(mixedText)?.[1];
	assert.ok(compactAnchor && shownBulkAnchor);

	const followUp = await applyTool.execute("apply", {
		path: "target.txt", proof_id: mixed.details.proofId,
		changes: [
			{ action: "replace", anchors: [compactAnchor], lines: "final small" },
			{ action: "replace", anchors: [shownBulkAnchor], lines: "final bulk" },
		],
	} as never, undefined, undefined, context);
	assert.equal(followUp.details.disposition, "succeeded");
	const finalText = await readFile(target, "utf8");
	assert.match(finalText, /final small/);
	assert.match(finalText, /final bulk/);
});

// [喵喵喵]: 两个远端 change 同时缺行；验证一次恢复后整批可重提，而非逐块拒绝。
test("disjoint changes recover all missing ranges before an explicit batch retry", async (t) => {
	const { registeredTools } = await registerExtensionForTest();
	const search = registeredTools.get(HLEDIT_SEARCH_ANCHORS_TOOL)!;
	const apply = registeredTools.get(HLEDIT_APPLY_FILE_CHANGES_TOOL)!;
	const directory = await mkdtemp(join(tmpdir(), ".batch-recovery-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const original = Array.from({ length: 1600 }, (_, i) => `row-${i + 1}`);
	const target = join(directory, "target.txt");
	await writeFile(target, original.join("\n") + "\n");
	const context = { cwd: directory };
	const read = await search.execute("search", { path: "target.txt", pattern: "^row-(1|3|4|1598|1600)$" } as never, undefined, undefined, context);
	const anchor = (n: number) => read.details.read!.lines.find((line) => line.line === n)!.anchor;
	const changes = [
		{ action: "replace" as const, anchors: [anchor(1), anchor(4)], lines: "first" },
		{ action: "replace" as const, anchors: [anchor(1598), anchor(1600)], lines: "last" },
	];
	const recovered = await apply.execute("recover", { path: "target.txt", proof_id: read.details.proofId, changes } as never, undefined, undefined, context);
	assert.equal(recovered.details.disposition, "rejected");
	assert.deepEqual(recovered.details.recoveredReads?.flatMap((page) => page.lines.map((line) => line.line)), [2, 1599]);
	assert.doesNotMatch(recovered.content[0]!.text, /continue with (?:offset|windows)/);
	assert.equal(await readFile(target, "utf8"), original.join("\n") + "\n");
	const result = await apply.execute("retry", { path: "target.txt", proof_id: recovered.details.proofId, changes } as never, undefined, undefined, context);
	assert.equal(result.details.disposition, "succeeded");
	assert.equal(await readFile(target, "utf8"), ["first", ...original.slice(4, 1597), "last"].join("\n") + "\n");
});


test("historical ranges never consume inserted or replaced interior lines, but surviving targets still work", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), ".hledit-epoch-ranges-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const { registeredTools } = await registerExtensionForTest();
	const call = (name: string, params: unknown) => registeredTools.get(name)!.execute("epoch", params as never, undefined, undefined, { cwd: directory });
	for (const operation of ["insert_after", "replace", "replace_without_lines"]) {
		await t.test(operation, async () => {
			const path = `${operation}.txt`;
			await writeFile(join(directory, path), "one\ntwo\nthree\n");
			const initial = await call(HLEDIT_READ_ANCHORS_TOOL, { path, windows: [{ offset: 1, limit: 160 }] });
			const [first, middle, last] = initial.details.read!.lines;
			const changes = operation === "insert_after"
				? [{ action: "insert_after" as const, anchors: [first!.anchor], lines: "inserted" }]
				: operation === "replace"
					? [{ action: "replace" as const, anchors: [middle!.anchor], lines: "changed" }]
					: [{ action: "replace" as const, anchors: [middle!.anchor], lines: "" }];
			const edited = await call(HLEDIT_APPLY_FILE_CHANGES_TOOL, { path, proof_id: initial.details.proofId, changes });
			assert.equal(edited.details.disposition, "succeeded");
			const before = await readFile(join(directory, path), "utf8");
			const blocked = await call(HLEDIT_APPLY_FILE_CHANGES_TOOL, { path, proof_id: initial.details.proofId,
				changes: [{ action: "replace", anchors: [first!.anchor, last!.anchor], lines: "" }] });
			assert.equal(blocked.details.disposition, "rejected");
			assert.equal(blocked.details.error?.code, operation === "insert_after" ? "target_changed" : "target_consumed");
			assert.equal(blocked.details.error?.nextAction, "relocate_target");
			assert.equal(blocked.details.recoveredReads, undefined);
			assert.equal(await readFile(join(directory, path), "utf8"), before);
			const survivor = await call(HLEDIT_APPLY_FILE_CHANGES_TOOL, { path, proof_id: initial.details.proofId,
				changes: [{ action: "replace", anchors: [last!.anchor], lines: "THREE" }] });
			assert.equal(survivor.details.disposition, "succeeded");
		});
	}
});
