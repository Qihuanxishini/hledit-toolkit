import assert from "node:assert/strict";
import test from "node:test";

import { HLEDIT_APPLY_FILE_CHANGES_TOOL, HLEDIT_READ_ANCHORS_TOOL } from "../src/active-tools.ts";
import { computeAnchorTag } from "../src/anchor-hash.ts";
import {
	formatReadProofFailure,
	MAX_EVIDENCE_BYTES_PER_FILE,
	MAX_EVIDENCE_RECORDS_PER_FILE,
	ReadEvidenceStore,
} from "../src/read-evidence.ts";
import type { HleditReadMetadata } from "../src/result.ts";
import type { FileChangeParams } from "../src/schema.ts";

const REVISION_A = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const REVISION_B = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const REVISION_C = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
const REVISION_D = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";
const PATH = "/workspace/target.txt";

type ReadMetadataOptions = {
	pattern?: string;
	truncated?: boolean;
	totalLines?: number;
};

function readMetadata(
	revision: string,
	lines: Array<{ line: number; anchor: string; text?: string; textTruncated?: boolean }>,
	options: ReadMetadataOptions = {},
): HleditReadMetadata {
	const firstLine = lines[0]?.line;
	const lastLine = lines.at(-1)?.line;
	const pattern = options.pattern;
	const totalLines = options.totalLines ?? Math.max(lastLine ?? 0, 10);
	const truncated = options.truncated === true;
	return {
		path: "target.txt",
		revision,
		requested: {
			offset: firstLine ?? 1,
			limit: Math.max(1, lines.length),
			...(pattern ? { pattern } : {}),
		},
		actual: {
			...(firstLine !== undefined ? { firstLine } : {}),
			...(lastLine !== undefined ? { lastLine } : {}),
			lineCount: lines.length,
			totalLines,
		},
		lines: lines.map((line) => ({
			line: line.line,
			anchor: line.anchor,
			text: line.text ?? `line ${line.line}`,
			textTruncated: line.textTruncated === true,
		})),
		truncated,
		...(truncated && lastLine !== undefined ? { nextOffset: lastLine + 1 } : {}),
		textTruncated: lines.some((line) => line.textTruncated === true),
		eof: pattern === undefined && !truncated && lastLine === totalLines,
	};
}

function replaceRange(startAnchor: string, endAnchor: string): FileChangeParams["changes"] {
	return [{ operation: "replace", start_anchor: startAnchor, end_anchor: endAnchor, lines: ["replacement"] }];
}

// 成功 selection 自 Phase 4 起附带 consumedLines（内部消费行证据）；proof 断言
// 只核对 proof 本身，失败断言保持整体 deepEqual。
function assertProofSelection(
	selection: ReturnType<ReadEvidenceStore["selectProof"]>,
	expected: Record<string, unknown>,
): void {
	if ("proof" in expected) {
		assert.ok("proof" in selection, `expected proof selection, got ${JSON.stringify(selection)}`);
		assert.deepEqual({ proof: selection.proof }, expected);
		return;
	}
	assert.deepEqual(selection, expected);
}

function applyDetails(
	disposition: "succeeded" | "rejected" | "unavailable" | "outcome_unknown",
	extra: Record<string, unknown> = {},
): Record<string, unknown> {
	return { disposition, evidencePath: PATH, ...extra };
}

test("ReadEvidenceStore merges unfiltered windows from the same revision", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [
		{ line: 2, anchor: "2#AAA" },
		{ line: 3, anchor: "3#AAB" },
	]));
	store.recordRead(PATH, readMetadata(REVISION_A, [
		{ line: 4, anchor: "4#AAC" },
		{ line: 5, anchor: "5#AAD" },
	]));

	const selection = store.selectProof(PATH, replaceRange("2#AAA", "5#AAD"));
	assertProofSelection(selection, {
		proof: {
			revision: REVISION_A,
			anchors: ["2#AAA", "3#AAB", "4#AAC", "5#AAD"],
		},
	});
	assert.ok("proof" in selection);
	assert.deepEqual([...selection.consumedLines], [
		[2, { anchor: "2#AAA", text: "line 2" }],
		[3, { anchor: "3#AAB", text: "line 3" }],
		[4, { anchor: "4#AAC", text: "line 4" }],
		[5, { anchor: "5#AAD", text: "line 5" }],
	]);
	const subset = store.selectProof(PATH, replaceRange("3#AAB", "3#AAB"));
	assert.ok("proof" in subset);
	assert.deepEqual([...subset.consumedLines.keys()], [3]);
	assert.equal(subset.consumedLines.get(3), selection.consumedLines.get(3));
});

test("ReadEvidenceStore discards prior windows when revision changes", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [{ line: 1, anchor: "1#AAA" }]));
	store.recordRead(PATH, readMetadata(REVISION_B, [{ line: 2, anchor: "2#BBB" }]));

	const selection = store.selectProof(PATH, replaceRange("1#AAA", "2#BBB"));
	assert.ok("failure" in selection);
	assert.equal(selection.failure.code, "insufficient_read_proof");
	assert.deepEqual(selection.failure.recoveryRanges, [{ start: 1, end: 1 }]);
});

test("search rows establish partial proof without bridging gaps", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [
		{ line: 2, anchor: "2#AAB" },
		{ line: 5, anchor: "5#AAE" },
	], { pattern: "line" }));

	assertProofSelection(store.selectProof(PATH, [
		{ operation: "replace", start_anchor: "2#AAB", end_anchor: "2#AAB", lines: ["two"] },
		{ operation: "insert_after", anchor: "5#AAE", lines: ["six"] },
	]), {
		proof: { revision: REVISION_A, anchors: ["2#AAB", "5#AAE"] },
	});

	const spanningSelection = store.selectProof(PATH, replaceRange("2#AAB", "5#AAE"));
	assert.ok("failure" in spanningSelection);
	assert.equal(spanningSelection.failure.code, "insufficient_read_proof");
	assert.deepEqual(spanningSelection.failure.recoveryRanges, [{ start: 3, end: 4 }]);

	const mismatchedAnchor = store.selectProof(PATH, replaceRange("2#ZZZ", "2#ZZZ"));
	assert.ok("failure" in mismatchedAnchor);
	assert.equal(mismatchedAnchor.failure.code, "insufficient_read_proof");
	assert.equal(mismatchedAnchor.failure.anchorMismatch?.line, 2);
});

// 同一物理行可被多个 change 引用；每个提交锚点都必须独立验证，不能按行号覆盖。
test("proof validation checks every endpoint submitted for the same line", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [{ line: 2, anchor: "2#AAB" }]));

	const selection = store.selectProof(PATH, [
		{ operation: "insert_before", anchor: "2#ZZZ", lines: ["before"] },
		{ operation: "insert_after", anchor: "2#AAB", lines: ["after"] },
	]);
	assert.ok("failure" in selection);
	assert.equal(selection.failure.code, "insufficient_read_proof");
	assert.equal(selection.failure.anchorMismatch?.line, 2);
	assert.match(formatReadProofFailure("target.txt", selection.failure), /NOT WRITTEN — changes\[0\]\.anchors\[0\] mismatch: 2#ZZZ\. Check the intended source/);
	assert.deepEqual(selection.failure.recoveryRanges, [{ start: 1, end: 4 }]);
});

test("search context merges with unfiltered proof from the same revision", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [{ line: 2, anchor: "2#AAB" }]));
	store.recordRead(PATH, readMetadata(REVISION_A, [
		{ line: 3, anchor: "3#AAC" },
		{ line: 4, anchor: "4#AAD" },
	], { pattern: "line" }));

	assertProofSelection(store.selectProof(PATH, replaceRange("2#AAB", "4#AAD")), {
		proof: { revision: REVISION_A, anchors: ["2#AAB", "3#AAC", "4#AAD"] },
	});
});

test("search pagination records complete rows but excludes text-truncated rows", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [
		{ line: 4, anchor: "4#AAD" },
		{ line: 5, anchor: "5#AAE", textTruncated: true },
	], { pattern: "line", truncated: true }));

	assert.ok("proof" in store.selectProof(PATH, replaceRange("4#AAD", "4#AAD")));
	const truncatedSelection = store.selectProof(PATH, replaceRange("5#AAE", "5#AAE"));
	assert.ok("failure" in truncatedSelection);
	assert.equal(truncatedSelection.failure.code, "insufficient_read_proof");
	assert.deepEqual(truncatedSelection.failure.recoveryRanges, [{ start: 5, end: 5 }]);

	store.recordRead(PATH, readMetadata(REVISION_A, [{ line: 6, anchor: "6#AAF" }]));
	store.recordRead(PATH, readMetadata(REVISION_A, [
		{ line: 6, anchor: "6#AAF", textTruncated: true },
	], { pattern: "line" }));
	assert.ok("proof" in store.selectProof(PATH, replaceRange("6#AAF", "6#AAF")));
});

test("empty search reads keep same-revision proof and drop proof once the revision changes", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [{ line: 1, anchor: "1#AAA" }]), "first");
	store.recordRead(PATH, readMetadata(REVISION_A, [], { pattern: "missing" }), "unused");
	assert.equal(store.getProofId(PATH), "first");
	assertProofSelection(store.selectProof(PATH, replaceRange("1#AAA", "1#AAA"), "first"), {
		proof: { revision: REVISION_A, anchors: ["1#AAA"] },
	});

	store.recordRead(PATH, readMetadata(REVISION_B, [], { pattern: "missing" }));
	assert.equal(store.getProofId(PATH), undefined);
	const selection = store.selectProof(PATH, replaceRange("1#AAA", "1#AAA"));
	assert.ok("failure" in selection);
	assert.equal(selection.failure.code, "insufficient_read_proof");
	assert.deepEqual(selection.failure.recoveryRanges, [{ start: 1, end: 1 }]);
});

test("every proof id issued for the current revision stays valid until the revision changes", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [{ line: 1, anchor: "1#AAA" }]), "page1");
	store.recordRead(PATH, readMetadata(REVISION_A, [{ line: 2, anchor: "2#BBB" }]), "page2");
	assert.equal(store.getProofId(PATH), "page2");
	for (const proofId of ["page1", "page2"]) {
		assertProofSelection(store.selectProof(PATH, replaceRange("1#AAA", "2#BBB"), proofId), {
			proof: { revision: REVISION_A, anchors: ["1#AAA", "2#BBB"] },
		});
	}

	store.recordRead(PATH, readMetadata(REVISION_B, [{ line: 1, anchor: "1#AAA" }]), "fresh");
	const expired = store.selectProof(PATH, replaceRange("1#AAA", "1#AAA"), "page1");
	assert.ok("failure" in expired);
	assert.equal(expired.failure.code, "invalid_proof_id");
	assert.equal("retryProofId" in expired.failure, false);
	const guidance = formatReadProofFailure("target.txt", expired.failure);
	assert.match(guidance, /unknown or expired/);
	assert.doesNotMatch(guidance, /Use proof_id: fresh|offset:/);
	assertProofSelection(store.selectProof(PATH, replaceRange("1#AAA", "1#AAA"), "fresh"), {
		proof: { revision: REVISION_B, anchors: ["1#AAA"] },
	});
});

test("oversized ranges fail without enumerating every requested line", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [{ line: 1, anchor: "1#AAA" }], { totalLines: Number.MAX_SAFE_INTEGER }));

	const selection = store.selectProof(PATH, replaceRange("1#AAA", "9007199254740991#BBB"));
	assert.ok("failure" in selection);
	assert.equal(selection.failure.code, "evidence_capacity_exceeded");
	assert.equal("recoveryRanges" in selection.failure, false);
	assert.equal(selection.failure.proofGap, undefined);
	const guidance = formatReadProofFailure("target.txt", selection.failure);
	assert.match(guidance, /Reading more cannot make it fit/);
	assert.match(guidance, /splitting forfeits whole-batch atomicity/);
	assert.doesNotMatch(guidance, /Call read|offset:|nextOffset/);
});


test("an unknown proof never turns unverified old coordinates into recovery instructions", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [{ line: 1, anchor: "1#AAA" }]), "current");
	const selection = store.selectProof(PATH, replaceRange("11000#BBB", "11000#BBB"), "expired");
	assert.ok("failure" in selection);
	assert.equal(selection.failure.code, "invalid_proof_id");
	assert.equal("retryProofId" in selection.failure, false);
	const guidance = formatReadProofFailure("target.txt", selection.failure);
	assert.match(guidance, /unknown or expired/);
	assert.doesNotMatch(guidance, /offset:|no additional read is required/);
});

test("capacity preflight counts merged consumed ranges, not distance between separate edits", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [{ line: 1, anchor: "1#AAA" }, { line: 12000, anchor: "12000#BBB" }], { pattern: "target" }));
	assert.ok("proof" in store.selectProof(PATH, [...replaceRange("1#AAA", "1#AAA"), ...replaceRange("12000#BBB", "12000#BBB")]));
	const selection = store.selectProof(PATH, [...replaceRange("1#AAA", "6000#BBB"), ...replaceRange("1#AAA", "6000#BBB")]);
	assert.ok("failure" in selection);
	assert.equal(selection.failure.code, "insufficient_read_proof");
});

test("evidence eviction is distinguished from an ordinary unread gap and survives more reads", () => {
	const store = new ReadEvidenceStore();
	const largeText = "x".repeat(Math.floor(MAX_EVIDENCE_BYTES_PER_FILE / 2));
	store.recordRead(PATH, readMetadata(REVISION_A, [{ line: 1, anchor: "1#AAA", text: largeText }]));
	store.recordRead(PATH, readMetadata(REVISION_A, [{ line: 2, anchor: "2#BBB", text: largeText }]));
	store.recordRead(PATH, readMetadata(REVISION_A, [{ line: 3, anchor: "3#CCC" }]));
	const selection = store.selectProof(PATH, replaceRange("1#AAA", "3#CCC"));
	assert.ok("failure" in selection);
	assert.equal(selection.failure.code, "read_evidence_evicted");
	assert.match(formatReadProofFailure("target.txt", selection.failure), /rather than paging the whole file again/);
	assert.ok("proof" in store.selectProof(PATH, replaceRange("2#BBB", "3#CCC")));
	store.recordRead(PATH, readMetadata(REVISION_B, [{ line: 3, anchor: "3#CCC" }]));
	const nextRevision = store.selectProof(PATH, replaceRange("1#AAA", "3#CCC"));
	assert.ok("failure" in nextRevision);
	assert.equal(nextRevision.failure.code, "insufficient_read_proof");
});

test("proof failure guidance covers the complete first missing range", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [{ line: 3, anchor: "3#AAA" }], { totalLines: 500 }));

	const selection = store.selectProof(PATH, [
		{ operation: "replace", start_anchor: "3#AAA", end_anchor: "3#AAA", lines: ["three"] },
		{ operation: "replace", start_anchor: "387#BBB", end_anchor: "415#CCC", lines: ["section"] },
	]);
	assert.ok("failure" in selection);
	assert.equal(selection.failure.code, "insufficient_read_proof");
	assert.deepEqual(selection.failure.recoveryRanges, [{ start: 387, end: 415 }]);
	assert.deepEqual(selection.failure.proofGap, {
		start: 387,
		end: 415,
		changeNumber: 2,
		reference: "changes[1]",
		operation: "replace",
		requiredStart: 387,
		requiredEnd: 415,
	});
	assert.match(selection.failure.message, /changes\[1\] \(replace 387-415\)/);
	assert.match(formatReadProofFailure("target.txt", selection.failure), /offset: 385, limit: 33/);
});

// [喵喵喵]: 一次补读覆盖同一 change 的全部未读跨度，避免 sparse evidence
// 造成多轮 apply → 补读循环。(2026-07-28)
test("proof guidance covers every unresolved gap in the affected change", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [
		{ line: 1, anchor: "1#AAA" },
		{ line: 10, anchor: "10#AAB" },
		{ line: 20, anchor: "20#AAC" },
	], { pattern: "line" }));

	const selection = store.selectProof(PATH, replaceRange("1#AAA", "20#AAC"));
	assert.ok("failure" in selection);
	assert.equal(selection.failure.code, "insufficient_read_proof");
	assert.deepEqual(selection.failure.proofGap, {
		start: 2,
		end: 9,
		changeNumber: 1,
		reference: "changes[0]",
		operation: "replace",
		requiredStart: 1,
		requiredEnd: 20,
	});
	assert.deepEqual(selection.failure.suggestedReadRange, { start: 2, end: 19 });
	assert.match(formatReadProofFailure("target.txt", selection.failure), /offset: 1, limit: 21/);
});

test("proof gap keeps the original change number when changes are out of file order", () => {
	const store = new ReadEvidenceStore();
	const selection = store.selectProof(PATH, [
		{ operation: "replace", start_anchor: "10#AAA", end_anchor: "20#AAB", lines: ["later"] },
		{ operation: "replace", start_anchor: "1#AAC", end_anchor: "9#AAD", lines: [] },
	]);

	assert.ok("failure" in selection);
	assert.equal(selection.failure.code, "insufficient_read_proof");
	assert.deepEqual(selection.failure.requiredRanges, [{ start: 1, end: 9 }, { start: 10, end: 20 }]);
	assert.deepEqual(selection.failure.proofGap, {
		start: 1,
		end: 9,
		changeNumber: 2,
		reference: "changes[1]",
		operation: "replace",
		requiredStart: 1,
		requiredEnd: 9,
	});
	assert.deepEqual(selection.failure.recoveryRanges, [{ start: 1, end: 20 }]);
	assert.deepEqual(selection.failure.suggestedReadRange, { start: 1, end: 9 });
});

test("proof recovery prefers a spanning range over a boundary insert", () => {
	const store = new ReadEvidenceStore();
	const selection = store.selectProof(PATH, [
		{ operation: "insert_before", anchor: "2#AAA", lines: ["prefix"] },
		{ operation: "replace", start_anchor: "2#AAA", end_anchor: "5#AAB", lines: ["body"] },
	]);

	assert.ok("failure" in selection);
	assert.equal(selection.failure.code, "insufficient_read_proof");
	assert.deepEqual(selection.failure.proofGap, {
		start: 2,
		end: 5,
		changeNumber: 2,
		reference: "changes[1]",
		operation: "replace",
		requiredStart: 2,
		requiredEnd: 5,
	});
	assert.deepEqual(selection.failure.requiredRanges, [{ start: 2, end: 5 }]);
	assert.deepEqual(selection.failure.suggestedReadRange, { start: 2, end: 5 });
});

test("proof failure identifies the affected operation and continuous gap in a disjoint batch", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [
		{ line: 9, anchor: "9#AAA" },
		...Array.from({ length: 9 }, (_, index) => ({ line: 138 + index, anchor: `${138 + index}#AAA` })),
		{ line: 263, anchor: "263#AAA" },
		...Array.from({ length: 21 }, (_, index) => ({ line: 1044 + index, anchor: `${1044 + index}#AAA` })),
	], { pattern: "line" }));

	const selection = store.selectProof(PATH, [
		{ operation: "insert_after", anchor: "9#AAA", lines: ["inserted"] },
		{ operation: "replace", start_anchor: "138#AAA", end_anchor: "263#AAA", lines: ["section"] },
		{ operation: "replace", start_anchor: "1044#AAA", end_anchor: "1064#AAA", lines: [] },
	]);
	assert.ok("failure" in selection);
	assert.deepEqual(selection.failure.proofGap, {
		start: 147,
		end: 262,
		changeNumber: 2,
		reference: "changes[1]",
		operation: "replace",
		requiredStart: 138,
		requiredEnd: 263,
	});
	assert.equal(
		selection.failure.message,
		"changes[1] (replace 138-263) requires complete read proof for every source line in the inclusive range; missing lines 147-262. Endpoint anchors alone are insufficient.",
	);
	const guidance = formatReadProofFailure("target.txt", selection.failure);
	assert.match(guidance, /offset: 145, limit: 120/);
	assert.match(guidance, /proof_id from the latest successful read page and current anchors/);
	assert.doesNotMatch(guidance, /147, 148, 149/);
});

// [喵喵喵]: proof failure 正文锁定首个受影响 change、连续缺口和下一步补读，
// 防止模型把最多 20 个 details 行号误当作完整缺口。(2026-07-28)
test("model body snapshot: plugin-side proof failure with targeted reread", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [{ line: 3, anchor: "3#AAA" }]));

	const selection = store.selectProof(PATH, replaceRange("3#AAA", "5#CCC"));
	assert.ok("failure" in selection);
	assert.equal(
		formatReadProofFailure("target.txt", selection.failure),
		"Valid read proof does not cover every source line required by this change. Batch was not started and no content was written.\n" +
		"Reason: changes[0] (replace 3-5) requires complete read proof for every source line in the inclusive range; missing lines 4-5. Endpoint anchors alone are insufficient.\n" +
		'Call read({ path: "target.txt", offset: 2, limit: 12 }) first and confirm all required source lines for changes[0] through line 5.\n' +
		"After the read succeeds, use proof_id from the latest successful read page and current anchors, then resubmit the edit batch.",
	);
});

test("successful apply replaces old evidence with updated anchors", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [{ line: 1, anchor: "1#AAA" }]));
	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("succeeded", {
		revision: REVISION_B,
		updatedAnchorSpans: [{
			lines: [{ line: 4, anchor: "4#BBB", text: "changed", textTruncated: false }],
			offset: 4,
			limit: 1,
			desiredLimit: 1,
			truncated: false,
		}],
	}), "/workspace");

	assert.ok("failure" in store.selectProof(PATH, [{ operation: "insert_after", anchor: "1#AAA", lines: ["next"] }]));
	assertProofSelection(store.selectProof(PATH, [{ operation: "insert_after", anchor: "4#BBB", lines: ["next"] }]), {
		proof: { revision: REVISION_B, anchors: ["4#BBB"] },
	});
});

test("uncertain apply invalidates evidence while a local rejection preserves it", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [{ line: 1, anchor: "1#AAA" }]));
	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("rejected", {
		error: { code: "reversed_anchor_range", message: "local request error" },
	}), "/workspace");
	assert.ok("proof" in store.selectProof(PATH, [{ operation: "insert_after", anchor: "1#AAA", lines: ["next"] }]));

	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("outcome_unknown"), "/workspace");
	assert.ok("failure" in store.selectProof(PATH, [{ operation: "insert_after", anchor: "1#AAA", lines: ["next"] }]));
});

test("an unavailable apply keeps evidence because the target was never written", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [{ line: 1, anchor: "1#AAA" }]));
	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("unavailable"), "/workspace");
	assertProofSelection(store.selectProof(PATH, [{ operation: "insert_after", anchor: "1#AAA", lines: ["next"] }]), {
		proof: { revision: REVISION_A, anchors: ["1#AAA"] },
	});
});

test("failed read calls preserve existing evidence", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [{ line: 1, anchor: "1#AAA" }]));
	store.updateFromToolResult(HLEDIT_READ_ANCHORS_TOOL, {
		disposition: "rejected",
		evidencePath: PATH,
		error: { code: "range", message: "outside file" },
	}, "/workspace");
	store.updateFromToolResult(HLEDIT_READ_ANCHORS_TOOL, {
		disposition: "unavailable",
		evidencePath: PATH,
	}, "/workspace");

	assertProofSelection(store.selectProof(PATH, [{ operation: "insert_after", anchor: "1#AAA", lines: ["next"] }]), {
		proof: { revision: REVISION_A, anchors: ["1#AAA"] },
	});
});

test("a same-revision no-op apply merges its window instead of shrinking evidence", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [
		{ line: 1, anchor: "1#AAA" },
		{ line: 2, anchor: "2#AAB" },
		{ line: 3, anchor: "3#AAC" },
		{ line: 4, anchor: "4#AAD" },
		{ line: 5, anchor: "5#AAE" },
	]));
	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("succeeded", {
		revision: REVISION_A,
		contentChanged: false,
		updatedAnchorSpans: [{
			lines: [{ line: 3, anchor: "3#AAC", text: "line 3", textTruncated: false }],
			offset: 3,
			limit: 1,
			desiredLimit: 1,
			truncated: false,
		}],
	}), "/workspace");

	// 远离窗口的旧证据在同 revision 下仍然字节级有效，必须保留。
	assertProofSelection(store.selectProof(PATH, replaceRange("1#AAA", "2#AAB")), {
		proof: { revision: REVISION_A, anchors: ["1#AAA", "2#AAB"] },
	});
	assertProofSelection(store.selectProof(PATH, [{ operation: "insert_after", anchor: "5#AAE", lines: ["next"] }]), {
		proof: { revision: REVISION_A, anchors: ["5#AAE"] },
	});
});

test("complete stale context becomes evidence for its current revision", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [{ line: 2, anchor: "2#AAA" }]));
	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("rejected", {
		proofId: "stale-proof",
		error: {
			code: "stale",
			message: "stale",
			currentRevision: REVISION_B,
			currentAnchors: {
				lines: [
					{ line: 2, anchor: "2#BBB", text: "changed", textTruncated: false },
					{ line: 3, anchor: "3#BBC", text: "three", textTruncated: false },
				],
				offset: 2,
				limit: 2,
				desiredLimit: 2,
				truncated: false,
			},
		},
	}), "/workspace");

	assert.equal(store.getProofId(PATH), "stale-proof");
	assertProofSelection(store.selectProof(PATH, replaceRange("2#BBB", "3#BBC")), {
		proof: { revision: REVISION_B, anchors: ["2#BBB", "3#BBC"] },
	});
});

test("stale snapshot totalLines restores the out-of-range precheck on its generation", () => {
	const store = new ReadEvidenceStore();
	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("rejected", {
		proofId: "stale-proof",
		error: {
			code: "stale",
			message: "stale",
			currentRevision: REVISION_B,
			totalLines: 3,
			currentAnchors: {
				lines: [
					{ line: 2, anchor: "2#BBB", text: "changed", textTruncated: false },
					{ line: 3, anchor: "3#BBC", text: "three", textTruncated: false },
				],
				offset: 2,
				limit: 2,
				desiredLimit: 2,
				truncated: false,
			},
		},
	}), "/workspace");

	const selection = store.selectProof(PATH, replaceRange("5#BBE", "6#BBF"));
	assert.ok("failure" in selection);
	assert.equal(selection.failure.code, "invalid_anchor_range");
});


test("a same-revision stale rejection preserves existing evidence when its snapshot is truncated", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [{ line: 2, anchor: "2#AAA" }]));
	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("rejected", {
		error: {
			code: "stale",
			message: "stale",
			currentRevision: REVISION_A,
			currentAnchors: {
				lines: [{ line: 2, anchor: "2#AAA", text: "line 2", textTruncated: false }],
				offset: 2,
				limit: 1,
				desiredLimit: 2,
				truncated: true,
			},
		},
	}), "/workspace");

	assert.ok("proof" in store.selectProof(PATH, [{ operation: "insert_after", anchor: "2#AAA", lines: ["x"] }]));
});

test("truncated stale context invalidates old evidence without creating new proof", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [{ line: 2, anchor: "2#AAA" }]));
	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("rejected", {
		error: {
			code: "stale",
			message: "stale",
			currentRevision: REVISION_B,
			currentAnchors: {
				lines: [{ line: 2, anchor: "2#BBB", text: "changed", textTruncated: false }],
				offset: 2,
				limit: 1,
				desiredLimit: 2,
				truncated: true,
			},
		},
	}), "/workspace");

	assert.ok("failure" in store.selectProof(PATH, [{ operation: "insert_after", anchor: "2#BBB", lines: ["next"] }]));
});

test("branch restoration replays only tool results present on the current branch", () => {
	const read = readMetadata(REVISION_A, [{ line: 1, anchor: "1#AAA" }], { totalLines: 1 });
	const readEntry = {
		type: "message",
		message: {
			role: "toolResult",
			toolName: HLEDIT_READ_ANCHORS_TOOL,
			details: { evidenceVersion: 2, disposition: "succeeded", evidencePath: PATH, proofId: "read-proof", read },
		},
	};
	const failedReadEntry = {
		type: "message",
		message: {
			role: "toolResult",
			toolName: HLEDIT_READ_ANCHORS_TOOL,
			details: { evidenceVersion: 2, disposition: "rejected", evidencePath: PATH, error: { code: "range", message: "outside file" } },
		},
	};
	const store = new ReadEvidenceStore();
	store.restoreFromBranch({
		cwd: "/workspace",
		sessionManager: { getBranch: () => [readEntry, failedReadEntry] },
	} as never);
	assert.ok("proof" in store.selectProof(PATH, [{ operation: "insert_after", anchor: "1#AAA", lines: ["next"] }]));

	store.restoreFromBranch({
		cwd: "/workspace",
		sessionManager: {
			getBranch: () => [
				readEntry,
				{
					type: "message",
					message: {
						role: "toolResult",
						toolName: HLEDIT_APPLY_FILE_CHANGES_TOOL,
						details: applyDetails("outcome_unknown", { evidenceVersion: 2 }),
					},
				},
			],
		},
	} as never);
	assert.ok("failure" in store.selectProof(PATH, [{ operation: "insert_after", anchor: "1#AAA", lines: ["next"] }]));
});

test("terminal recovery branches replay the pages they already read", () => {
	// 补读的每条终止分支都会把已完成的页记进实时 evidence；重放侧漏掉任何一个 code，
	// 切 branch / reload 之后的状态就会和实时状态分歧。
	for (const code of ["source_line_truncated", "proof_recovery_read_failed", "proof_recovery_budget_exceeded"]) {
		const store = new ReadEvidenceStore();
		store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("rejected", {
			path: "target.txt",
			error: { code, message: code },
			recoveredReads: [readMetadata(REVISION_A, [{ line: 2, anchor: "2#BBB" }], { truncated: true })],
		}), "/workspace");

		assertProofSelection(store.selectProof(PATH, [{ operation: "insert_after", anchor: "2#BBB", lines: ["next"] }]), {
			proof: { revision: REVISION_A, anchors: ["2#BBB"] },
		});
	}
});

test("branch restoration replays targeted proof recovered by a rejected apply", () => {
	const recoveredRead = readMetadata(REVISION_A, [{ line: 2, anchor: "2#BBB" }], { truncated: true });
	const store = new ReadEvidenceStore();
	store.restoreFromBranch({
		cwd: "/workspace",
		sessionManager: {
			getBranch: () => [{
				type: "message",
				message: {
					role: "toolResult",
					toolName: HLEDIT_APPLY_FILE_CHANGES_TOOL,
					details: applyDetails("rejected", {
						evidenceVersion: 2, proofId: "recovery-proof",
						path: "target.txt",
						error: { code: "insufficient_read_proof", message: "read recovered" },
						recoveredReads: [recoveredRead],
					}),
				},
			}],
		},
	} as never);

	assertProofSelection(store.selectProof(PATH, [{ operation: "insert_after", anchor: "2#BBB", lines: ["next"] }], "recovery-proof"), {
		proof: { revision: REVISION_A, anchors: ["2#BBB"] },
	});
});

test("malformed recovered reads do not restore proof", () => {
	const recoveredRead = readMetadata(REVISION_A, [{ line: 2, anchor: "2#BBB" }], { truncated: true });
	const store = new ReadEvidenceStore();
	store.restoreFromBranch({
		cwd: "/workspace",
		sessionManager: {
			getBranch: () => [{
				type: "message",
				message: {
					role: "toolResult",
					toolName: HLEDIT_APPLY_FILE_CHANGES_TOOL,
					details: applyDetails("rejected", {
						evidenceVersion: 2, proofId: "recovery-proof",
						path: "target.txt",
						error: { code: "insufficient_read_proof", message: "malformed" },
						recoveredReads: [{ ...recoveredRead, lines: [{}] }],
					}),
				},
			}],
		},
	} as never);
	assert.ok("failure" in store.selectProof(PATH, [{ operation: "insert_after", anchor: "2#BBB", lines: ["next"] }]));
});

test("path-mismatched recovered reads do not restore proof", () => {
	const store = new ReadEvidenceStore();
	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("rejected", {
		path: "other.txt",
		error: { code: "insufficient_read_proof", message: "mismatched" },
		recoveredReads: [readMetadata(REVISION_A, [{ line: 2, anchor: "2#BBB" }], { truncated: true })],
	}), "/workspace");
	assert.ok("failure" in store.selectProof(PATH, [{ operation: "insert_after", anchor: "2#BBB", lines: ["next"] }]));
});

test("a successful apply remaps out-of-range evidence to shifted line numbers", () => {
	const store = new ReadEvidenceStore();
	const texts = new Map<number, string>([
		[1, "alpha"],
		[2, "bravo"],
		[3, "charlie"],
		[4, ""],
		[5, "echo"],
	]);
	store.recordRead(PATH, readMetadata(REVISION_A, [...texts].map(([line, text]) => ({
		line,
		anchor: computeAnchorTag(line, text),
		text,
	}))));

	// 第 2 行替换为两行：行 3-5 平移 +1；结构行（旧行 4 空行）hash 也随行号重算。
	const newWindowLines = [
		{ line: 2, anchor: computeAnchorTag(2, "BRAVO-1"), text: "BRAVO-1", textTruncated: false },
		{ line: 3, anchor: computeAnchorTag(3, "BRAVO-2"), text: "BRAVO-2", textTruncated: false },
	];
	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("succeeded", {
		revision: REVISION_B,
		editDeltas: [{ oldStart: 2, oldEnd: 2, delta: 1 }],
		updatedAnchorSpans: [{ lines: newWindowLines, offset: 2, limit: 2, desiredLimit: 2, truncated: false }],
	}), "/workspace");

	// 未受影响的行 1 原样保留；旧行 3/5 平移到 4/6；旧行 4（空行，结构行）hash 重算。
	const shiftedCharlie = computeAnchorTag(4, "charlie");
	const shiftedBlank = computeAnchorTag(5, "");
	const shiftedEcho = computeAnchorTag(6, "echo");
	assertProofSelection(store.selectProof(PATH, [{ operation: "insert_after", anchor: computeAnchorTag(1, "alpha"), lines: ["x"] }]), {
		proof: { revision: REVISION_B, anchors: [computeAnchorTag(1, "alpha")] },
	});
	assertProofSelection(store.selectProof(PATH, replaceRange(shiftedCharlie, shiftedBlank)), {
		proof: { revision: REVISION_B, anchors: [shiftedCharlie, shiftedBlank] },
	});
	assertProofSelection(store.selectProof(PATH, [{ operation: "insert_after", anchor: shiftedEcho, lines: ["x"] }]), {
		proof: { revision: REVISION_B, anchors: [shiftedEcho] },
	});
	// 窗口行与平移行同处一份证据。
	assertProofSelection(store.selectProof(PATH, [{ operation: "insert_after", anchor: newWindowLines[0]!.anchor, lines: ["x"] }]), {
		proof: { revision: REVISION_B, anchors: [newWindowLines[0]!.anchor] },
	});
});

test("submitting a pre-edit anchor uses a verified rename without rereading", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [
		{ line: 1, anchor: computeAnchorTag(1, "alpha"), text: "alpha" },
		{ line: 2, anchor: computeAnchorTag(2, "bravo"), text: "bravo" },
		{ line: 3, anchor: computeAnchorTag(3, "charlie"), text: "charlie" },
	]));
	const oldProof = store.getProofId(PATH);
	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("succeeded", {
		revision: REVISION_B,
		editDeltas: [{ oldStart: 2, oldEnd: 2, delta: 1 }],
		updatedAnchorSpans: [{
			lines: [
				{ line: 2, anchor: computeAnchorTag(2, "BRAVO-1"), text: "BRAVO-1", textTruncated: false },
				{ line: 3, anchor: computeAnchorTag(3, "BRAVO-2"), text: "BRAVO-2", textTruncated: false },
			],
			offset: 2,
			limit: 2,
			desiredLimit: 2,
			truncated: false,
		}],
	}), "/workspace");

	// 模型提交编辑前的旧行 3 锚点：唯一更名且完整 proof 仍成立时直接规范化。
	const staleAnchor = computeAnchorTag(3, "charlie");
	const renamedAnchor = computeAnchorTag(4, "charlie");
	const selection = store.selectProof(PATH, [{ operation: "insert_after", anchor: staleAnchor, lines: ["x"] }], oldProof);
	assert.ok("proof" in selection);
	assert.deepEqual(selection.proof, { revision: REVISION_B, anchors: [renamedAnchor] });
	assert.deepEqual(selection.normalizedChanges, [{ operation: "insert_after", anchor: renamedAnchor, lines: ["x"] }]);
	assert.deepEqual(selection.renamedAnchors, [{ requested: staleAnchor, current: renamedAnchor }]);
});

test("a rename hint does not hide an unrelated proof gap in the same batch", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [
		{ line: 1, anchor: computeAnchorTag(1, "alpha"), text: "alpha" },
		{ line: 2, anchor: computeAnchorTag(2, "bravo"), text: "bravo" },
		{ line: 3, anchor: computeAnchorTag(3, "charlie"), text: "charlie" },
	]));
	const oldProof = store.getProofId(PATH);
	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("succeeded", {
		revision: REVISION_B,
		editDeltas: [{ oldStart: 2, oldEnd: 2, delta: 1 }],
		updatedAnchorSpans: [{
			lines: [
				{ line: 2, anchor: computeAnchorTag(2, "BRAVO-1"), text: "BRAVO-1", textTruncated: false },
				{ line: 3, anchor: computeAnchorTag(3, "BRAVO-2"), text: "BRAVO-2", textTruncated: false },
			],
			offset: 2,
			limit: 2,
			desiredLimit: 2,
			truncated: false,
		}],
	}), "/workspace");

	// 同一批次：一个可由更名解释的旧锚点 + 一个从未读取的远端范围。
	// 纯更名指引会诱导一次注定失败的重提交；必须同时给出剩余缺口的定向重读。
	const staleAnchor = computeAnchorTag(3, "charlie");
	const selection = store.selectProof(PATH, [
		{ operation: "insert_after", anchor: staleAnchor, lines: ["x"] },
		{ operation: "replace", start_anchor: computeAnchorTag(8, "hotel"), end_anchor: computeAnchorTag(9, "india"), lines: ["y"] },
	], oldProof);
	assert.ok("failure" in selection);
	assert.equal(selection.failure.code, "proof_source_unavailable");
	const formatted = formatReadProofFailure("target.txt", selection.failure);
	assert.doesNotMatch(formatted, /offset:/);
	assert.match(formatted, /old coordinates will not be used/);
});

test("verified rename chains normalize to the latest anchor", () => {
	const REVISION_C = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [
		{ line: 1, anchor: computeAnchorTag(1, "alpha"), text: "alpha" },
		{ line: 2, anchor: computeAnchorTag(2, "bravo"), text: "bravo" },
		{ line: 3, anchor: computeAnchorTag(3, "charlie"), text: "charlie" },
	]));
	const oldProof = store.getProofId(PATH);
	// 编辑 1：第 2 行替换为两行（charlie 3 -> 4）。
	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("succeeded", {
		revision: REVISION_B,
		editDeltas: [{ oldStart: 2, oldEnd: 2, delta: 1 }],
		updatedAnchorSpans: [{
			lines: [
				{ line: 2, anchor: computeAnchorTag(2, "BRAVO-1"), text: "BRAVO-1", textTruncated: false },
				{ line: 3, anchor: computeAnchorTag(3, "BRAVO-2"), text: "BRAVO-2", textTruncated: false },
			],
			offset: 2,
			limit: 2,
			desiredLimit: 2,
			truncated: false,
		}],
	}), "/workspace");
	// 编辑 2：文件顶部插入一行（charlie 4 -> 5）。
	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("succeeded", {
		revision: REVISION_C,
		editDeltas: [{ oldStart: 1, oldEnd: 0, delta: 1 }],
		updatedAnchorSpans: [{
			lines: [{ line: 1, anchor: computeAnchorTag(1, "HEADER"), text: "HEADER", textTruncated: false }],
			offset: 1,
			limit: 1,
			desiredLimit: 1,
			truncated: false,
		}],
	}), "/workspace");

	// 提交最早一轮读取的锚点：唯一更名链直接规范化到最新名字。
	const oldestAnchor = computeAnchorTag(3, "charlie");
	const latestAnchor = computeAnchorTag(5, "charlie");
	const selection = store.selectProof(PATH, [{ operation: "insert_after", anchor: oldestAnchor, lines: ["x"] }], oldProof);
	assert.ok("proof" in selection);
	assert.deepEqual(selection.proof, { revision: REVISION_C, anchors: [latestAnchor] });
	assert.deepEqual(selection.normalizedChanges, [{ operation: "insert_after", anchor: latestAnchor, lines: ["x"] }]);
	assert.deepEqual(selection.renamedAnchors, [{ requested: oldestAnchor, current: latestAnchor }]);

	assertProofSelection(store.selectProof(PATH, [{ operation: "insert_after", anchor: latestAnchor, lines: ["x"] }]), {
		proof: { revision: REVISION_C, anchors: [latestAnchor] },
	});
});

test("consumed and produced targets use distinct proof generations in live and replayed state", () => {
	const proofId = "read-generation";
	const oldAnchor = computeAnchorTag(2, "before");
	const newAnchor = computeAnchorTag(2, "after");
	const events = [
		{
			toolName: HLEDIT_READ_ANCHORS_TOOL,
			details: { disposition: "succeeded", evidencePath: PATH, proofId, read: readMetadata(REVISION_A, [{ line: 2, anchor: oldAnchor, text: "before" }], { totalLines: 2 }) },
		},
		{
			toolName: HLEDIT_APPLY_FILE_CHANGES_TOOL,
			details: applyDetails("succeeded", {
				revision: REVISION_B,
				editDeltas: [{ oldStart: 2, oldEnd: 2, delta: 0 }],
				updatedAnchorSpans: [{
					lines: [{ line: 2, anchor: newAnchor, text: "after", textTruncated: false }],
					offset: 2, limit: 1, desiredLimit: 1, truncated: false,
				}],
			}),
		},
	];
	const live = new ReadEvidenceStore();
	for (const event of events) live.updateFromToolResult(event.toolName, event.details, "/workspace");
	const publishedProof = live.getProofId(PATH)!;
	assert.notEqual(publishedProof, proofId);
	const replay = new ReadEvidenceStore();
	replay.restoreFromBranch({
		cwd: "/workspace",
		sessionManager: { getBranch: () => [...events].reverse().map((event) => ({ type: "message", message: { role: "toolResult", ...event } })) },
	} as never);

	for (const store of [live, replay]) {
		assertProofSelection(store.selectProof(PATH, replaceRange(newAnchor, newAnchor), publishedProof), {
			proof: { revision: REVISION_B, anchors: [newAnchor] },
		});
		const consumed = store.selectProof(PATH, replaceRange(oldAnchor, oldAnchor), proofId);
		assert.ok("failure" in consumed);
		assert.equal(consumed.failure.code, "target_consumed");
		store.recordRead(PATH, readMetadata(REVISION_B, [{ line: 2, anchor: newAnchor, text: "after" }]), "next-read");
		// [喵喵喵]: 同代追加读取不改变旧代引用的含义。
		assertProofSelection(store.selectProof(PATH, replaceRange(newAnchor, newAnchor), publishedProof), {
			proof: { revision: REVISION_B, anchors: [newAnchor] },
		});
		store.recordRead(PATH, readMetadata(REVISION_C, [{ line: 2, anchor: newAnchor, text: "after" }]), "changed-read");
		const expired = store.selectProof(PATH, replaceRange(newAnchor, newAnchor), publishedProof);
		assert.ok("failure" in expired);
		assert.equal(expired.failure.code, "invalid_proof_id");
	}
});

test("evidence consumed by the edit is dropped and never remapped", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [
		{ line: 1, anchor: computeAnchorTag(1, "alpha"), text: "alpha" },
		{ line: 2, anchor: computeAnchorTag(2, "bravo"), text: "bravo" },
	]));
	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("succeeded", {
		revision: REVISION_B,
		editDeltas: [{ oldStart: 2, oldEnd: 2, delta: 0 }],
		updatedAnchorSpans: [{
			lines: [{ line: 2, anchor: computeAnchorTag(2, "BRAVO"), text: "BRAVO", textTruncated: false }],
			offset: 2,
			limit: 1,
			desiredLimit: 1,
			truncated: false,
		}],
	}), "/workspace");

	// 旧行 2 的证据必须被窗口的新内容取代，而不是把旧锚点平移过来。
	const selection = store.selectProof(PATH, [{ operation: "insert_after", anchor: computeAnchorTag(2, "bravo"), lines: ["x"] }]);
	assert.ok("failure" in selection);
	assertProofSelection(store.selectProof(PATH, [{ operation: "insert_after", anchor: computeAnchorTag(2, "BRAVO"), lines: ["x"] }]), {
		proof: { revision: REVISION_B, anchors: [computeAnchorTag(2, "BRAVO")] },
	});
});

test("a success without edit deltas falls back to window-only evidence", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [
		{ line: 1, anchor: computeAnchorTag(1, "alpha"), text: "alpha" },
		{ line: 9, anchor: computeAnchorTag(9, "iota"), text: "iota" },
	]));
	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("succeeded", {
		revision: REVISION_B,
		updatedAnchorSpans: [{
			lines: [{ line: 1, anchor: computeAnchorTag(1, "ALPHA"), text: "ALPHA", textTruncated: false }],
			offset: 1,
			limit: 1,
			desiredLimit: 1,
			truncated: false,
		}],
	}), "/workspace");

	assert.ok("failure" in store.selectProof(PATH, [{ operation: "insert_after", anchor: computeAnchorTag(9, "iota"), lines: ["x"] }]));
	assert.ok("proof" in store.selectProof(PATH, [{ operation: "insert_after", anchor: computeAnchorTag(1, "ALPHA"), lines: ["x"] }]));
});


test("same token in two proof generations selects distinct surviving targets", () => {
	const store = new ReadEvidenceStore();
	const beforeAnchor = computeAnchorTag(1, "before");
	const reusedAnchor = computeAnchorTag(2, "needle");
	const shiftedAnchor = computeAnchorTag(3, "needle");
	const afterAnchor = computeAnchorTag(3, "after");
	store.recordRead(PATH, readMetadata(REVISION_A, [
		{ line: 1, anchor: beforeAnchor, text: "before" },
		{ line: 2, anchor: reusedAnchor, text: "needle" },
		{ line: 3, anchor: afterAnchor, text: "after" },
	]));
	const oldProof = store.getProofId(PATH);
	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("succeeded", {
		revision: REVISION_B,
		editDeltas: [{ oldStart: 2, oldEnd: 1, delta: 1 }],
		updatedAnchorSpans: [{
			lines: [
				{ line: 2, anchor: reusedAnchor, text: "needle", textTruncated: false },
				{ line: 3, anchor: shiftedAnchor, text: "needle", textTruncated: false },
			],
			offset: 2,
			limit: 2,
			desiredLimit: 2,
			truncated: false,
		}],
	}), "/workspace");

	const oldTarget = store.selectProof(PATH, [{ operation: "insert_after", anchor: reusedAnchor, lines: ["x"] }], oldProof);
	assert.ok("proof" in oldTarget);
	assert.deepEqual(oldTarget.proof.anchors, [shiftedAnchor]);
	assertProofSelection(store.selectProof(PATH, [{ operation: "insert_after", anchor: reusedAnchor, lines: ["x"] }]), {
		proof: { revision: REVISION_B, anchors: [reusedAnchor] },
	});
	assertProofSelection(store.selectProof(PATH, [{ operation: "insert_after", anchor: shiftedAnchor, lines: ["x"] }]), {
		proof: { revision: REVISION_B, anchors: [shiftedAnchor] },
	});

	store.recordRead(PATH, readMetadata(REVISION_B, [{ line: 2, anchor: reusedAnchor, text: "needle" }]));
	assertProofSelection(store.selectProof(PATH, [{ operation: "insert_after", anchor: reusedAnchor, lines: ["x"] }]), {
		proof: { revision: REVISION_B, anchors: [reusedAnchor] },
	});
});


test("a consumed target cannot claim a shifted duplicate through its old proof", () => {
	const store = new ReadEvidenceStore();
	const consumedAnchor = computeAnchorTag(2, "needle");
	const duplicateAnchor = computeAnchorTag(3, "needle");
	store.recordRead(PATH, readMetadata(REVISION_A, [
		{ line: 2, anchor: consumedAnchor, text: "needle" },
		{ line: 3, anchor: duplicateAnchor, text: "needle" },
	]));
	const oldProof = store.getProofId(PATH);
	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("succeeded", {
		revision: REVISION_B,
		editDeltas: [{ oldStart: 2, oldEnd: 2, delta: -1 }],
		updatedAnchorSpans: [{
			lines: [{ line: 2, anchor: consumedAnchor, text: "needle", textTruncated: false }],
			offset: 2,
			limit: 1,
			desiredLimit: 1,
			truncated: false,
		}],
	}), "/workspace");

	const ambiguous = store.selectProof(PATH, [{ operation: "insert_after", anchor: consumedAnchor, lines: ["x"] }], oldProof);
	assert.ok("failure" in ambiguous);
	assert.equal(ambiguous.failure.code, "target_consumed");
	assert.ok("proof" in store.selectProof(PATH, [{ operation: "insert_after", anchor: consumedAnchor, lines: ["x"] }]));

	store.recordRead(PATH, readMetadata(REVISION_B, [{ line: 2, anchor: consumedAnchor, text: "needle" }]));
	assert.ok("proof" in store.selectProof(PATH, [{ operation: "insert_after", anchor: consumedAnchor, lines: ["x"] }]));
});


test("consumed historical identity stays revoked across delayed token reuse", () => {
	const store = new ReadEvidenceStore();
	const originalAnchor = computeAnchorTag(2, "needle");
	const shiftedAnchor = computeAnchorTag(3, "needle");
	const insertedAnchor = computeAnchorTag(2, "inserted");
	store.recordRead(PATH, readMetadata(REVISION_A, [
		{ line: 1, anchor: computeAnchorTag(1, "before"), text: "before" },
		{ line: 2, anchor: originalAnchor, text: "needle" },
		{ line: 3, anchor: computeAnchorTag(3, "after"), text: "after" },
	]));
	const oldProof = store.getProofId(PATH);

	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("succeeded", {
		revision: REVISION_B,
		editDeltas: [{ oldStart: 2, oldEnd: 1, delta: 1 }],
		updatedAnchorSpans: [{
			lines: [
				{ line: 2, anchor: insertedAnchor, text: "inserted", textTruncated: false },
				{ line: 3, anchor: shiftedAnchor, text: "needle", textTruncated: false },
			],
			offset: 2,
			limit: 2,
			desiredLimit: 2,
			truncated: false,
		}],
	}), "/workspace");
	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("succeeded", {
		revision: REVISION_C,
		editDeltas: [{ oldStart: 3, oldEnd: 3, delta: -1 }],
		updatedAnchorSpans: [{
			lines: [
				{ line: 2, anchor: insertedAnchor, text: "inserted", textTruncated: false },
				{ line: 3, anchor: computeAnchorTag(3, "after"), text: "after", textTruncated: false },
			],
			offset: 2,
			limit: 2,
			desiredLimit: 2,
			truncated: false,
		}],
	}), "/workspace");
	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("succeeded", {
		revision: REVISION_D,
		editDeltas: [{ oldStart: 2, oldEnd: 2, delta: 0 }],
		updatedAnchorSpans: [{
			lines: [{ line: 2, anchor: originalAnchor, text: "needle", textTruncated: false }],
			offset: 2,
			limit: 1,
			desiredLimit: 1,
			truncated: false,
		}],
	}), "/workspace");

	assert.ok("failure" in store.selectProof(PATH, [{ operation: "insert_after", anchor: originalAnchor, lines: ["x"] }], oldProof));
	store.recordRead(PATH, readMetadata(REVISION_D, [{ line: 2, anchor: originalAnchor, text: "needle" }]));
	assert.ok("proof" in store.selectProof(PATH, [{ operation: "insert_after", anchor: originalAnchor, lines: ["x"] }]));
});

test("branch restoration ignores retired names and non-v2 events without reviving or invalidating evidence", () => {
	const read = readMetadata(REVISION_A, [{ line: 1, anchor: "1#AAA" }], { totalLines: 1 });
	const entry = (toolName: string, details: Record<string, unknown>) => ({
		type: "message", message: { role: "toolResult", toolName, details },
	});
	const store = new ReadEvidenceStore();
	const restore = (...entries: ReturnType<typeof entry>[]) => store.restoreFromBranch({
		cwd: "/workspace", sessionManager: { getBranch: () => entries },
	} as never);
	const details = { disposition: "succeeded", evidencePath: PATH, proofId: "read-proof", read };
	const current = { ...details, evidenceVersion: 2 };
	for (const ignored of [
		entry("hledit_read_anchors", current),
		entry(HLEDIT_READ_ANCHORS_TOOL, details),
		entry("hledit_search_anchors", { ...details, evidenceVersion: 1 }),
	]) {
		restore(ignored);
		assert.equal(store.getProofId(PATH), undefined);
	}
	restore(
		entry("read", current),
		entry("hledit_apply_file_changes", applyDetails("outcome_unknown", { evidenceVersion: 2 })),
		entry("edit", applyDetails("outcome_unknown")),
	);
	assert.equal(store.getProofId(PATH), "read-proof");
});

test("a differing currentRevision invalidates evidence while a same-revision rejection preserves it", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [{ line: 1, anchor: "1#AAA" }]));
	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("rejected", {
		error: { code: "invalid", message: "zero write", currentRevision: REVISION_A },
	}), "/workspace");
	assert.ok("proof" in store.selectProof(PATH, [{ operation: "insert_after", anchor: "1#AAA", lines: ["x"] }]));

	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("rejected", {
		error: { code: "invalid", message: "zero write", currentRevision: REVISION_B },
	}), "/workspace");
	assert.ok("failure" in store.selectProof(PATH, [{ operation: "insert_after", anchor: "1#AAA", lines: ["x"] }]));
});

test("source_changed_before_commit invalidates evidence even when its revision matches", () => {
	const store = new ReadEvidenceStore();
	store.recordRead(PATH, readMetadata(REVISION_A, [{ line: 1, anchor: "1#AAA" }]));
	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("rejected", {
		error: { code: "source_changed_before_commit", message: "changed", currentRevision: REVISION_A },
	}), "/workspace");
	assert.ok("failure" in store.selectProof(PATH, [{ operation: "insert_after", anchor: "1#AAA", lines: ["x"] }]));
});

test("per-file record overflow keeps only the triggering fresh window", () => {
	const store = new ReadEvidenceStore();
	const oldLines = Array.from({ length: MAX_EVIDENCE_RECORDS_PER_FILE - 1 }, (_, index) => ({
		line: index + 1,
		anchor: `${index + 1}#AAA`,
	}));
	store.recordRead(PATH, readMetadata(REVISION_A, oldLines));
	store.recordRead(PATH, readMetadata(REVISION_A, [
		{ line: MAX_EVIDENCE_RECORDS_PER_FILE, anchor: `${MAX_EVIDENCE_RECORDS_PER_FILE}#AAB` },
		{ line: MAX_EVIDENCE_RECORDS_PER_FILE + 1, anchor: `${MAX_EVIDENCE_RECORDS_PER_FILE + 1}#AAC` },
	]));

	assert.ok("failure" in store.selectProof(PATH, [{ operation: "insert_after", anchor: "1#AAA", lines: ["x"] }]));
	assertProofSelection(store.selectProof(PATH, replaceRange(
		`${MAX_EVIDENCE_RECORDS_PER_FILE}#AAB`,
		`${MAX_EVIDENCE_RECORDS_PER_FILE + 1}#AAC`,
	)), {
		proof: {
			revision: REVISION_A,
			anchors: [`${MAX_EVIDENCE_RECORDS_PER_FILE}#AAB`, `${MAX_EVIDENCE_RECORDS_PER_FILE + 1}#AAC`],
		},
	});
});


test("capacity eviction expires old proofs while keeping the newly published window usable", () => {
	const store = new ReadEvidenceStore();
	const originalLine = MAX_EVIDENCE_RECORDS_PER_FILE - 1;
	const lines = Array.from({ length: originalLine }, (_, index) => {
		const line = index + 1;
		const text = line === originalLine ? "needle" : `line ${line}`;
		return { line, anchor: computeAnchorTag(line, text), text };
	});
	const reusedAnchor = computeAnchorTag(originalLine, "needle");
	const shiftedAnchor = computeAnchorTag(originalLine + 1, "needle");
	store.recordRead(PATH, readMetadata(REVISION_A, lines));
	const oldProof = store.getProofId(PATH);

	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("succeeded", {
		revision: REVISION_B,
		editDeltas: [{ oldStart: originalLine, oldEnd: originalLine - 1, delta: 1 }],
		updatedAnchorSpans: [{
			lines: [
				{ line: originalLine, anchor: reusedAnchor, text: "needle", textTruncated: false },
				{ line: originalLine + 1, anchor: shiftedAnchor, text: "needle", textTruncated: false },
			],
			offset: originalLine,
			limit: 2,
			desiredLimit: 2,
			truncated: false,
		}],
	}), "/workspace");

	assert.ok("failure" in store.selectProof(PATH, [{ operation: "insert_after", anchor: reusedAnchor, lines: ["x"] }], oldProof));
	assert.ok("proof" in store.selectProof(PATH, [{ operation: "insert_after", anchor: reusedAnchor, lines: ["x"] }]));
	assert.ok("proof" in store.selectProof(PATH, [{ operation: "insert_after", anchor: shiftedAnchor, lines: ["x"] }]));

	store.recordRead(PATH, readMetadata(REVISION_B, [
		{ line: originalLine, anchor: reusedAnchor, text: "needle" },
	]));
	assert.ok("proof" in store.selectProof(PATH, [{ operation: "insert_after", anchor: reusedAnchor, lines: ["x"] }]));
});


test("historical remap capacity cannot evict a fitting current produced window", () => {
	const store = new ReadEvidenceStore();
	const lineCount = 6_000;
	const lines = Array.from({ length: lineCount }, (_, index) => {
		const line = index + 1;
		const text = `line ${line}`;
		return { line, anchor: computeAnchorTag(line, text), text };
	});
	const insertedAnchor = computeAnchorTag(1, "header");
	store.recordRead(PATH, readMetadata(REVISION_A, lines));
	const oldProof = store.getProofId(PATH);
	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("succeeded", {
		revision: REVISION_B,
		editDeltas: [{ oldStart: 1, oldEnd: 0, delta: 1 }],
		updatedAnchorSpans: [{
			lines: [{ line: 1, anchor: insertedAnchor, text: "header", textTruncated: false }],
			offset: 1,
			limit: 1,
			desiredLimit: 1,
			truncated: false,
		}],
	}), "/workspace");

	assert.ok("failure" in store.selectProof(PATH, [{ operation: "insert_after", anchor: lines[0]!.anchor, lines: ["x"] }], oldProof));
	assert.ok("proof" in store.selectProof(PATH, [{ operation: "insert_after", anchor: insertedAnchor, lines: ["x"] }]));
	store.recordRead(PATH, readMetadata(REVISION_B, [{ line: 1, anchor: insertedAnchor, text: "header" }]));
	assert.ok("proof" in store.selectProof(PATH, [{ operation: "insert_after", anchor: insertedAnchor, lines: ["x"] }]));
});

test("an oversized UTF-8 fresh window leaves no evidence", () => {
	const store = new ReadEvidenceStore();
	const oversizedText = "界".repeat(Math.floor(MAX_EVIDENCE_BYTES_PER_FILE / 3) + 1);
	store.recordRead(PATH, readMetadata(REVISION_A, [{ line: 1, anchor: "1#AAA", text: oversizedText }]));
	assert.ok("failure" in store.selectProof(PATH, [{ operation: "insert_after", anchor: "1#AAA", lines: ["x"] }]));
});

test("session record overflow evicts whole files deterministically in tool-result order", () => {
	const lineCount = 9_000;
	const reads = Array.from({ length: 6 }, (_, fileIndex) => {
		const path = `/workspace/target-${fileIndex}.txt`;
		const lines = Array.from({ length: lineCount }, (_, index) => ({ line: index + 1, anchor: `${index + 1}#AAA` }));
		return { path, read: readMetadata(REVISION_A, lines, { totalLines: lineCount }) };
	});
	const assertEvictionState = (store: ReadEvidenceStore) => {
		assert.ok("failure" in store.selectProof(reads[0]!.path, [{ operation: "insert_after", anchor: "1#AAA", lines: ["x"] }]));
		assert.ok("proof" in store.selectProof(reads[1]!.path, [{ operation: "insert_after", anchor: "1#AAA", lines: ["x"] }]));
		assert.ok("proof" in store.selectProof(reads[5]!.path, [{ operation: "insert_after", anchor: "1#AAA", lines: ["x"] }]));
	};

	const live = new ReadEvidenceStore();
	for (const entry of reads) live.recordRead(entry.path, entry.read);
	assertEvictionState(live);

	const replayed = new ReadEvidenceStore();
	replayed.restoreFromBranch({
		cwd: "/workspace",
		sessionManager: {
			getBranch: () => reads.map((entry) => ({
				type: "message",
				message: {
					role: "toolResult",
					toolName: HLEDIT_READ_ANCHORS_TOOL,
					details: { evidenceVersion: 2, disposition: "succeeded", evidencePath: entry.path, read: entry.read },
				},
			})),
		},
	} as never);
	assertEvictionState(replayed);
});

test("session byte overflow evicts whole files deterministically in tool-result order", () => {
	// 每个文件约 3.9 MiB（低于单文件上限），5 个文件越过 16 MiB session 上限，
	// 恰好淘汰最旧的一个。字节侧与条数侧共用同一份增量占用核算。
	const bulkText = "界".repeat(1_300_000);
	const store = new ReadEvidenceStore();
	const paths = Array.from({ length: 5 }, (_, index) => `/workspace/bulk-${index}.txt`);
	for (const path of paths) {
		store.recordRead(path, readMetadata(REVISION_A, [{ line: 1, anchor: "1#AAA", text: bulkText }]));
	}

	const insertAt = (path: string) => store.selectProof(path, [{ operation: "insert_after", anchor: "1#AAA", lines: ["x"] }]);
	assert.ok("failure" in insertAt(paths[0]!));
	for (const path of paths.slice(1)) assert.ok("proof" in insertAt(path));
});

test("branch restoration starts session usage accounting from zero", () => {
	// restoreFromBranch 丢弃全部旧 evidence；若累计占用没有跟着归零，上一条 branch 的
	// 字节会永久计入总量，重放出来的证据会被容量判定立刻淘汰。
	const bulkText = "界".repeat(1_300_000);
	const store = new ReadEvidenceStore();
	// 4 个文件约 14.9 MiB：低于 session 上限，实时阶段不触发淘汰。
	for (let index = 0; index < 4; index++) {
		store.recordRead(`/workspace/stale-${index}.txt`, readMetadata(REVISION_A, [{ line: 1, anchor: "1#AAA", text: bulkText }], { totalLines: 1 }));
	}

	const restoredPath = "/workspace/restored.txt";
	const restoredRead = readMetadata(REVISION_A, [{ line: 1, anchor: "1#AAA", text: bulkText }], { totalLines: 1 });
	store.restoreFromBranch({
		cwd: "/workspace",
		sessionManager: {
			getBranch: () => [{
				type: "message",
				message: {
					role: "toolResult",
					toolName: HLEDIT_READ_ANCHORS_TOOL,
					details: { evidenceVersion: 2, disposition: "succeeded", evidencePath: restoredPath, read: restoredRead },
				},
			}],
		},
	} as never);

	assert.ok("proof" in store.selectProof(restoredPath, [{ operation: "insert_after", anchor: "1#AAA", lines: ["x"] }]));
});


test("returning to an earlier byte revision never revives a consumed proof target", () => {
	const store = new ReadEvidenceStore();
	const anchor = computeAnchorTag(1, "original");
	store.recordRead(PATH, readMetadata(REVISION_A, [{ line: 1, anchor, text: "original" }], { totalLines: 1 }), "original-proof");
	for (const [revision, text] of [[REVISION_B, "changed"], [REVISION_A, "original"]]) {
		store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("succeeded", {
			revision, contentChanged: true, editDeltas: [{ oldStart: 1, oldEnd: 1, delta: 0 }],
			updatedAnchorSpans: [{ offset: 1, limit: 1, desiredLimit: 1, truncated: false,
				lines: [{ line: 1, anchor: computeAnchorTag(1, text!), text, textTruncated: false }] }],
		}), "/workspace");
	}
	const historical = store.selectProof(PATH, replaceRange(anchor, anchor), "original-proof");
	assert.ok("failure" in historical);
	assert.equal(historical.failure.code, "target_consumed");
	assert.ok("proof" in store.selectProof(PATH, replaceRange(anchor, anchor), store.getProofId(PATH)));
});

test("recovery capacity prioritizes the entire requested target over unrelated cached lines", () => {
	const store = new ReadEvidenceStore();
	const row = (line: number) => ({ line, anchor: computeAnchorTag(line, "x"), text: "x" });
	store.recordRead(PATH, readMetadata(REVISION_A, Array.from({ length: 9998 }, (_, i) => row(i + 1)), { totalLines: 11000 }), "before-recovery");
	const reads = [readMetadata(REVISION_A, Array.from({ length: 12 }, (_, i) => row(i + 9999)), { totalLines: 11000, truncated: true })];
	const ranges = [{ start: 9990, end: 10010 }];
	assert.equal(store.canRetainRecovery(PATH, reads, "recovered", ranges), true);
	assert.equal(store.getProofId(PATH), "before-recovery");
	const event = applyDetails("rejected", { error: { code: "insufficient_read_proof", message: "gap" },
		path: "target.txt", proofId: "recovered", recoveredReads: reads, recoveryRequiredRanges: ranges });
	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, event, "/workspace");
	assert.ok("proof" in store.selectProof(PATH, replaceRange(row(9990).anchor, row(10010).anchor), "recovered"));
	assert.ok("failure" in store.selectProof(PATH, replaceRange(row(1).anchor, row(1).anchor), "recovered"));
});

test("recovery cannot claim readiness when complete required text exceeds the byte budget", () => {
	const store = new ReadEvidenceStore();
	const text = "x".repeat(40000);
	const row = (line: number) => ({ line, anchor: computeAnchorTag(line, text), text });
	store.recordRead(PATH, readMetadata(REVISION_A, Array.from({ length: 103 }, (_, i) => row(i + 1)), { totalLines: 105 }), "before-recovery");
	const reads = [104, 105].map((line) => readMetadata(REVISION_A, [row(line)], { totalLines: 105, truncated: line < 105 }));
	const ranges = [{ start: 1, end: 105 }];
	assert.equal(store.canRetainRecovery(PATH, reads, "recovered", ranges), false);
	assert.equal(store.getProofId(PATH), "before-recovery");
	store.updateFromToolResult(HLEDIT_APPLY_FILE_CHANGES_TOOL, applyDetails("rejected", {
		path: "target.txt", error: { code: "evidence_capacity_exceeded", message: "too much source" }, proofId: "recovered",
		recoveredReads: reads, recoveryRequiredRanges: ranges,
	}), "/workspace");
	assert.ok("failure" in store.selectProof(PATH, replaceRange(row(1).anchor, row(105).anchor), "recovered"));
});
