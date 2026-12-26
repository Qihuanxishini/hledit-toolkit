import assert from "node:assert/strict";
import test from "node:test";
import {
	HLEDIT_APPLY_FILE_CHANGES_TOOL, HLEDIT_READ_ANCHORS_TOOL, HLEDIT_SEARCH_ANCHORS_TOOL,
	preferAnchoredEditingTools,
} from "../src/active-tools.ts";

const AVAILABLE = ["read", "read_windows", "hledit_search_anchors", "edit"];

test("preferAnchoredEditingTools preserves existing tools even if they use retired names", () => {
	const active = ["read", "edit", "hledit", "bash", "hledit_read_anchors", "hledit_apply_file_changes"];
	assert.deepEqual(preferAnchoredEditingTools(active, [...AVAILABLE, ...active]), [
		...active, HLEDIT_READ_ANCHORS_TOOL, HLEDIT_SEARCH_ANCHORS_TOOL,
	]);
});

test("preferAnchoredEditingTools does not duplicate replacement tools", () => {
	assert.deepEqual(
		preferAnchoredEditingTools(["read", HLEDIT_READ_ANCHORS_TOOL, HLEDIT_SEARCH_ANCHORS_TOOL, HLEDIT_APPLY_FILE_CHANGES_TOOL], AVAILABLE),
		["read", HLEDIT_READ_ANCHORS_TOOL, HLEDIT_SEARCH_ANCHORS_TOOL, HLEDIT_APPLY_FILE_CHANGES_TOOL],
	);
});
