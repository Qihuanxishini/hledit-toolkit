export const HLEDIT_READ_TOOL = "read";
export const HLEDIT_READ_ANCHORS_TOOL = "read_windows";
export const HLEDIT_SEARCH_ANCHORS_TOOL = "hledit_search_anchors";
export const HLEDIT_APPLY_FILE_CHANGES_TOOL = "edit";

const READ_TOOLS: readonly string[] = [HLEDIT_READ_TOOL, HLEDIT_READ_ANCHORS_TOOL, HLEDIT_SEARCH_ANCHORS_TOOL];
const ANCHORED_TOOLS = [...READ_TOOLS, HLEDIT_APPLY_FILE_CHANGES_TOOL];

export function preferAnchoredEditingTools(activeTools: string[], availableTools: readonly string[]): string[] {
	return [...new Set([
		...activeTools,
		...ANCHORED_TOOLS.filter((name) => availableTools.includes(name)),
	])];
}

export function isAnchoredReadTool(name: string): boolean {
	return READ_TOOLS.includes(name);
}

export function isAnchoredResult(name: string, details: Record<string, unknown>): boolean {
	return details.evidenceVersion === 2 && ANCHORED_TOOLS.includes(name);
}
