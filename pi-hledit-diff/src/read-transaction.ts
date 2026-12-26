import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";

import { HLEDIT_READ_ANCHORS_TOOL, HLEDIT_SEARCH_ANCHORS_TOOL } from "./active-tools.ts";
import type { HleditRun } from "./cli.ts";
import { withFileHeader } from "./display-path.ts";
import { ReadEvidenceStore, resolveReadEvidencePath } from "./read-evidence.ts";
import { buildReadArgs, buildSearchArgs, DEFAULT_READ_LIMIT, formatReadWindow, MAX_READ_LIMIT, MAX_READ_WINDOWS, normalizeSearchRequest } from "./read-args.ts";
import { readAnchorsResult } from "./read-result.ts";
import { normalizeWindowsRequest, readWindowsResult, type WindowsRequest } from "./read-windows.ts";
import { rejectedToolResult, type TextResult } from "./result.ts";
import type { ReadAnchorsParams, SearchAnchorsParams } from "./schema.ts";

export type HleditReadRunner = (
	args: string[],
	stdin: string | undefined,
	cwd: string,
	signal: AbortSignal | undefined,
) => Promise<HleditRun>;

// CLI 读取、响应校验和 evidence 更新是同一文件队列中的一个完整状态事务。
export async function runReadAnchorsTransaction(
	params: ReadAnchorsParams,
	cwd: string,
	signal: AbortSignal | undefined,
	evidence: ReadEvidenceStore,
	run: HleditReadRunner,
	toolName: string = HLEDIT_READ_ANCHORS_TOOL,
): Promise<TextResult> {
	const request = normalizeWindowsRequest(params, cwd);
	if (!request) return rejectedToolResult(
		`Use windows: [{ ${formatReadWindow({ offset: 1, limit: DEFAULT_READ_LIMIT })} }] with 1-${MAX_READ_WINDOWS} ranges; offsets and limits must be positive safe integers, with limit at most ${MAX_READ_LIMIT}.`,
		{ code: "invalid", message: "Invalid read windows." },
	);
	const evidencePath = await resolveReadEvidencePath(cwd, request.path);
	return runResolvedReadTransaction({ ...request, evidencePath }, cwd, signal, evidence, run, toolName);
}

// [喵喵喵]: 此边界只接收已解析目标，禁止再次解释 @、file URL 或 Unicode 空白。
export async function runResolvedReadTransaction(
	request: WindowsRequest & { evidencePath: string },
	cwd: string,
	signal: AbortSignal | undefined,
	evidence: ReadEvidenceStore,
	run: HleditReadRunner,
	toolName: string,
): Promise<TextResult> {
	const { evidencePath } = request;
	return withFileMutationQueue(evidencePath, async () => {
		// [喵喵喵]: 多窗口仍使用同一份 96 KiB 快照；由合并后的物理段数决定能否分页取证。
		const single = request.windows.length === 1 ? { path: request.path, ...request.windows[0]! } : undefined;
		const result = single
			? readAnchorsResult(await run(buildReadArgs(single), undefined, cwd, signal), single)
			: readWindowsResult(await run(["read-windows", "--", request.path], JSON.stringify({ windows: request.windows }), cwd, signal), request);
		const queuedResult = { ...result, details: { ...result.details, path: request.path, evidencePath } };
		evidence.updateFromToolResult(toolName, queuedResult.details, cwd);
		return withFileHeader(queuedResult, cwd);
	});
}

export async function runSearchAnchorsTransaction(
	params: SearchAnchorsParams,
	cwd: string,
	signal: AbortSignal | undefined,
	evidence: ReadEvidenceStore,
	run: HleditReadRunner,
): Promise<TextResult> {
	const request = normalizeSearchRequest(params, cwd);
	const evidencePath = await resolveReadEvidencePath(cwd, request.path);
	return withFileMutationQueue(evidencePath, async () => {
		const result = readAnchorsResult(await run(buildSearchArgs(request), undefined, cwd, signal), request);
		const queuedResult = { ...result, details: { ...result.details, path: request.path, evidencePath } };
		evidence.updateFromToolResult(HLEDIT_SEARCH_ANCHORS_TOOL, queuedResult.details, cwd);
		// [喵喵喵]: 0 命中不发新 id，但同 revision 的旧证据仍有效；把现有 id 回显给模型，
		// 避免它为了拿 id 再做一次无意义的重读。(2026-09-22)
		const retainedProofId = queuedResult.details.disposition === "succeeded" && !queuedResult.details.proofId
			? evidence.getProofId(evidencePath)
			: undefined;
		if (retainedProofId) {
			const first = queuedResult.content[0];
			if (first) first.text = `proof_id: ${retainedProofId}\n${first.text}`;
			queuedResult.details.proofId = retainedProofId;
		}
		return withFileHeader(queuedResult, cwd);
	});
}
