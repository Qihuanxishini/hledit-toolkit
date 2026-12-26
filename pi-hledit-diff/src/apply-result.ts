import { anchorTokenLine, lineFromAnchor } from "./anchor.ts";
import { HLEDIT_INSTALL_HINT, type HleditRun } from "./cli.ts";
import { fileChangeReference, isInsertChange } from "./file-changes.ts";
import { formatPostEditContext, parseAnchorContext, parseUpdatedAnchorSpans, type BatchAnchorContext } from "./post-edit-context.ts";
import { formatReadCall, suggestedReadWindow } from "./read-args.ts";
import {
	isIntegerAtLeast,
	isRawRevision,
	isRecord,
	parseEditDeltas,
	parseRunObject,
	producedLineRangesFromEditDeltas,
	type FileChangeAnchorField,
	type HleditDisposition,
	type HleditEditDelta,
	type HleditErrorMetadata,
	type HleditStaleAnchor,
	type TextResult,
} from "./result.ts";
import type { FileChangeParams } from "./schema.ts";

// batch apply 响应的严格校验、错误本地化与模型正文排版。

export type ApplyResultContext = {
	path?: string;
	changes?: FileChangeParams["changes"];
};

function lineDeltaSummary(parsed: Record<string, unknown>): string {
	return `+${parsed.linesAdded as number} -${parsed.linesDeleted as number}`;
}

function appendRemaps(
	lines: string[],
	result: Record<string, unknown>,
	staleAnchors: HleditStaleAnchor[] | undefined,
): void {
	if (!Array.isArray(result.remaps) || result.remaps.length === 0) {
		return;
	}

	const represented = new Set(
		staleAnchors?.map((anchor) => `${anchor.requestedAnchor}\0${anchor.currentAnchor ?? ""}`) ?? [],
	);
	const rendered = new Set<string>();
	for (const remap of result.remaps) {
		if (!isRecord(remap)) {
			continue;
		}
		const requested = typeof remap.requested === "string" ? remap.requested : undefined;
		const current = typeof remap.current === "string" ? remap.current : undefined;
		if (requested && represented.has(`${requested}\0${current ?? ""}`)) {
			continue;
		}
		const text = requested && current ? `- ${requested} -> ${current}` : requested ? `- ${requested}` : undefined;
		if (text) {
			rendered.add(text);
		}
	}
	if (rendered.size > 0) {
		lines.push("Other stale anchors:", ...rendered);
	}
}

function changeAnchorFields(change: FileChangeParams["changes"][number]): Array<[FileChangeAnchorField, string]> {
	switch (change.operation) {
		case "replace":
			return change.start_anchor === change.end_anchor
				? [["anchors[0]", change.start_anchor]]
				: [["anchors[0]", change.start_anchor], ["anchors[1]", change.end_anchor]];
		case "insert_before":
		case "insert_after":
			return [["anchors[0]", change.anchor]];
	}
}

function parseStaleAnchors(
	result: Record<string, unknown>,
	currentAnchors: BatchAnchorContext | undefined,
	context: ApplyResultContext,
): HleditStaleAnchor[] | undefined {
	if (!isIntegerAtLeast(result.failed, 0) || !Array.isArray(result.remaps)) {
		return undefined;
	}
	const change = context.changes?.[result.failed];
	if (!change) {
		return undefined;
	}

	const staleAnchors: HleditStaleAnchor[] = [];
	for (const [field, requestedAnchor] of changeAnchorFields(change)) {
		const remap = result.remaps.find(
			(candidate) => isRecord(candidate) && candidate.requested === requestedAnchor,
		);
		if (!isRecord(remap)) {
			continue;
		}
		const currentAnchor =
			anchorTokenLine(remap.current) !== undefined ? remap.current as string : undefined;
		const existing = staleAnchors.find(
			(candidate) => candidate.requestedAnchor === requestedAnchor && candidate.currentAnchor === currentAnchor,
		);
		if (existing) {
			existing.fields.push(field);
			continue;
		}
		const currentLine = currentAnchor
			? currentAnchors?.lines.find((line) => line.anchor === currentAnchor)
			: undefined;
		staleAnchors.push({
			changeNumber: result.failed + 1,
			fields: [field],
			requestedAnchor,
			...(currentAnchor ? { currentAnchor } : {}),
			...(currentLine ? { currentText: currentLine.text } : {}),
			...(currentLine?.textTruncated ? { currentTextTruncated: true as const } : {}),
		});
	}
	return staleAnchors.length > 0 ? staleAnchors : undefined;
}

function appendStaleAnchorDetails(lines: string[], staleAnchors: HleditStaleAnchor[] | undefined): void {
	if (!staleAnchors) {
		return;
	}

	lines.push(`Anchor verification for ${fileChangeReference(staleAnchors[0]!.changeNumber - 1)}:`);
	for (const staleAnchor of staleAnchors) {
		lines.push(`- ${staleAnchor.fields.join("/")}: ${staleAnchor.requestedAnchor} -> ${staleAnchor.currentAnchor ?? "(line no longer exists)"}`);
	}
	lines.push("Reconfirm targets from current source; mappings are diagnostic only, not automatic repairs or retries.");
}

function appendCurrentAnchorContext(lines: string[], context: BatchAnchorContext | undefined): void {
	if (!context) {
		return;
	}
	const lastLine = context.limit === 0 ? undefined : context.offset + context.limit - 1;
	lines.push(lastLine === undefined
		? "Current anchor snapshot at submission time (the file is empty):"
		: `Current anchor snapshot at submission time (local span: lines ${context.offset}-${lastLine}):`);
	lines.push(context.lines.map((line) => `${line.anchor}:${line.text}`).join("\n") || "(file is empty)");
	if (context.truncated || context.lines.some((line) => line.textTruncated)) {
		lines.push("The current snapshot is truncated and cannot establish complete read proof.");
	}
}

function staleReadInstruction(result: Record<string, unknown>, context: ApplyResultContext): string {
	const genericInstruction = "Before retrying, call read to reread the affected range. Do not reuse anchors from before the change.";
	if (!context.path) return genericInstruction;
	const failed = isIntegerAtLeast(result.failed, 0) ? result.failed : 0;
	const change = context.changes?.[failed];
	const targetLines = change ? changeAnchorFields(change).flatMap(([, anchor]) => {
		const line = lineFromAnchor(anchor);
		return line === undefined ? [] : [line];
	}) : [];
	if (targetLines.length === 0 && Array.isArray(result.remaps)) {
		for (const remap of result.remaps) {
			if (!isRecord(remap)) continue;
			const line = anchorTokenLine(remap.current ?? remap.requested);
			if (line !== undefined) targetLines.push(line);
		}
	}
	if (targetLines.length === 0) return genericInstruction;
	const end = Math.max(...targetLines);
	const { offset, limit, lastLine } = suggestedReadWindow(Math.min(...targetLines), end);
	return `Before retrying, call ${formatReadCall(context.path, { offset, limit })}${lastLine < end ? `, then continue with nextOffset through line ${end}` : ""}. Reconfirm the intended target; prior line numbers may have shifted. Do not reuse anchors from before the change.`;
}

function parseConflictIndexes(rawMessage: string): [number, number] | undefined {
	const match = /^edit (\d+) overlaps edit (\d+):/.exec(rawMessage);
	if (!match) return undefined;
	const indexes: [number, number] = [Number(match[1]), Number(match[2])];
	return indexes.every(Number.isSafeInteger) ? indexes : undefined;
}

function localizeInvalidApplyMessage(rawMessage: string, failedChange: number | undefined, changes: ApplyResultContext["changes"], indexes: [number, number] | undefined): string {
	const prefix = failedChange === undefined ? "The batch request" : fileChangeReference(failedChange - 1);
	const unknownField = /unknown field "([^"]+)"/.exec(rawMessage);
	if (unknownField) return `The batch JSON contains unsupported field ${JSON.stringify(unknownField[1])}. Check the field spelling.`;
	if (rawMessage.includes("batch request contains no edits")) return "The batch contains no changes.";
	if (rawMessage.includes("contains NUL")) return `${prefix} contains a NUL character. Remove the actual NUL from lines; literal source-code escape sequences are allowed.`;
	if (rawMessage.includes("contains LF")) return `${prefix} contains LF inside a CLI line-array element. Each element must contain exactly one logical line.`;
	if (rawMessage.includes("reinterpret leading U+FEFF")) return "The batch would reinterpret leading U+FEFF text as a UTF-8 BOM. Keep that character out of the first text position; existing file BOM metadata is preserved.";
	if (rawMessage.includes("invalid batch request")) return "The batch JSON shape is invalid and could not be parsed.";
	if (rawMessage.includes("invalid end anchor")) return `${prefix} has an invalid anchors[1] format.`;
	if (rawMessage.includes("invalid anchor")) return `${prefix} has an invalid anchors[0] format.`;
	if (rawMessage.includes("start line") && rawMessage.includes("> end line")) return `${prefix} starts after its end line.`;
	if (rawMessage.includes("insert does not accept end_pos")) return `${prefix} is an insert and requires exactly one anchor in anchors.`;
	if (rawMessage.includes("insert requires non-empty content")) return `${prefix} is an insert and lines must contain at least one line.`;
	if (rawMessage.includes("unknown op")) return `${prefix} uses an unsupported operation.`;
	if (rawMessage.includes("overlaps") || rawMessage.includes("conflicts") || rawMessage.includes("already consumed range")) {
		// [喵喵喵]: CLI 零基编号仅用于定位，模型直接看到公开 changes 下标。
		let subject = `${prefix} conflicts with another change`;
		if (indexes) {
			subject = `${fileChangeReference(indexes[0]!)} and ${fileChangeReference(indexes[1]!)} conflict`;
			const targets = indexes.map((index) => {
				const change = changes?.[index];
				if (!change) return undefined;
				return isInsertChange(change) ? `${change.operation} ${change.anchor}` : `replace ${change.start_anchor} through ${change.end_anchor}`;
			});
			if (targets.every(Boolean)) subject += ` (${targets.join(" vs ")})`;
		}
		return `${subject}: overlapping source ranges or insertion boundaries. Merge them or make them non-overlapping; rereading cannot resolve this conflict.`;
	}
	return `${prefix} is invalid. Check operation, anchors, range order, and lines.`;
}

function isReplacementSharingConflict(rawMessage: string): boolean {
	return rawMessage.includes("replace target") && rawMessage.includes("(os error 32)");
}

function localizeIOApplyMessage(rawMessage: string): string {
	const hardLinks = /file has (\d+) hard links/.exec(rawMessage);
	if (hardLinks) {
		return `The target has ${hardLinks[1]} hard links. The write was rejected because preserving link identity would require a non-atomic update.`;
	}
	if (rawMessage.includes("non-regular file")) return "The target is not a regular file, so the write was rejected.";
	if (rawMessage.includes("could not be read")) return "The target could not be read. Check its path, permissions, and whether it still exists.";
	if (rawMessage.includes("resolve target")) return "The target could not be resolved; its symlink may be broken or inaccessible.";
	if (rawMessage.includes("resolve parent")) return "The target directory could not be resolved.";
	if (rawMessage.includes("inspect hard links")) return "The target hard-link state could not be verified, so the write was rejected.";
	if (rawMessage.includes("create temporary sibling")) return "The temporary sibling required for an atomic write could not be created.";
	if (rawMessage.includes("preserve permissions")) return "The original file permissions could not be copied to the temporary file.";
	if (rawMessage.includes("write temporary file")) return "Writing the temporary file failed; the target was left unchanged.";
	if (rawMessage.includes("synchronize temporary file")) return "Synchronizing the temporary file failed; the target was left unchanged.";
	if (rawMessage.includes("close temporary file")) return "Closing the temporary file failed; the target was left unchanged.";
	if (rawMessage.includes("original file was restored unchanged")) return "The atomic target replacement failed partway, and the original file was restored unchanged.";
	if (isReplacementSharingConflict(rawMessage)) return "Atomic replacement was blocked by a Windows file-sharing conflict (os error 32).";
	if (rawMessage.includes("replace target")) return "The atomic target replacement failed.";
	return "The file operation failed. Check the path, permissions, file type, and link state.";
}

function parseApplyErrorMetadata(result: Record<string, unknown>, context: ApplyResultContext): HleditErrorMetadata | undefined {
	if (result.ok !== false || typeof result.error !== "string" || typeof result.message !== "string") return undefined;
	const failedChange = isIntegerAtLeast(result.failed, 0) ? result.failed + 1 : undefined;
	const currentAnchors = result.error === "stale" ? parseAnchorContext(result.currentAnchors) : undefined;
	const staleAnchors = result.error === "stale" ? parseStaleAnchors(result, currentAnchors, context) : undefined;
	const currentRevision = isRawRevision(result.currentRevision) ? result.currentRevision : undefined;
	// [喵喵喵]: stale 快照带的 totalLines 让 evidence 在该代上恢复越界预检；旧 CLI 缺字段时保持 undefined。
	const staleTotalLines = result.error === "stale" && isIntegerAtLeast(result.totalLines, 0) ? result.totalLines : undefined;
	const conflict = result.error === "invalid" ? parseConflictIndexes(result.message) : undefined;
	let message: string;
	switch (result.error) {
		case "stale":
			message = result.message === "read proof revision does not match the current file"
				? "The file revision changed since the read; the whole batch needs verification, even if its endpoint anchors still match."
				: failedChange === undefined ? "One or more anchors are stale." : `${fileChangeReference(failedChange - 1)} uses a stale anchor.`;
			break;
		case "insufficient_read_proof":
			message = "Read proof does not cover every original source line required by this change.";
			break;
		case "source_changed_before_commit":
			message = "The target changed before atomic commit. No content was written.";
			break;
		case "invalid":
			message = localizeInvalidApplyMessage(result.message, failedChange, context.changes, conflict);
			break;
		case "binary":
			message = "The target appears to be binary and cannot be modified as text.";
			break;
		case "encoding":
			message = "The target is not valid UTF-8 text; the edit was rejected to protect the original bytes.";
			break;
		case "directory":
			message = "The provided path is a directory, but hledit edits one concrete text file at a time.";
			break;
		case "io":
			message = localizeIOApplyMessage(result.message);
			break;
		default:
			message = `hledit rejected this edit (error code: ${result.error}).`;
	}
	return {
		code: result.error,
		message,
		rawMessage: result.message,
		...(conflict ? { conflictingChanges: [conflict[0] + 1, conflict[1] + 1] as [number, number] } : {}),
		...(staleAnchors ? { staleAnchors } : {}),
		...(currentAnchors ? { currentAnchors } : {}),
	...(staleTotalLines !== undefined ? { totalLines: staleTotalLines } : {}),
		...(currentRevision ? { currentRevision } : {}),
	};
}

// 模型可见正文统一英文；details 中保留 rawWarnings 原文供诊断。
function localizeApplyWarning(warning: string): string {
	if (warning.startsWith("file was replaced, but directory metadata could not be synchronized:")) {
		return "The file content was replaced, but directory metadata could not be synchronized; durability may be reduced in extreme scenarios such as power loss.";
	}
	if (warning.startsWith("file was replaced, but original recovery file ")) return warning;
	return "The file was modified successfully, but the write carries a durability warning; technical details are preserved in the tool result.";
}

// [喵喵喵]: CLI proof 拒绝在本地 evidence 选择之后理论上不可达，但既然仍被定义为
// 可恢复结果，兜底正文也必须给出具体补读动作。(2026-07-28)
function appendInsufficientReadProofRecovery(
	lines: string[],
	result: Record<string, unknown>,
	context: ApplyResultContext,
	error: HleditErrorMetadata,
): void {
	if (error.code !== "insufficient_read_proof") return;
	const failedIndex = isIntegerAtLeast(result.failed, 0) ? result.failed : undefined;
	const change = failedIndex === undefined ? undefined : context.changes?.[failedIndex];
	const resubmitInstruction = "use proof_id from the latest successful read page and current anchors, then resubmit the edit batch.";
	const genericInstruction = context.path
		? `Call read for ${JSON.stringify(context.path)} covering every source line required by the failed change, then ${resubmitInstruction}`
		: `Call read to reread every source line required by the failed change, then ${resubmitInstruction}`;
	if (failedIndex === undefined || !context.path || !change) {
		lines.push(genericInstruction);
		return;
	}

	let start: number | undefined;
	let end: number | undefined;
	if (isInsertChange(change)) {
		start = lineFromAnchor(change.anchor);
		end = start;
	} else {
		start = lineFromAnchor(change.start_anchor);
		end = lineFromAnchor(change.end_anchor);
	}
	if (start === undefined || end === undefined || end < start) {
		lines.push(genericInstruction);
		return;
	}

	const reference = fileChangeReference(failedIndex);
	const { offset, limit, lastLine: lastSuggestedLine } = suggestedReadWindow(start, end);
	const readCall = formatReadCall(context.path, { offset, limit });
	lines.push(lastSuggestedLine < end
		? `Call ${readCall} first, continue with nextOffset until line ${end} is covered, then ${resubmitInstruction}`
		: `Call ${readCall} to reread every source line required by ${reference}, then ${resubmitInstruction}`);
}
function formatApplyFailureResult(
	result: Record<string, unknown>,
	context: ApplyResultContext,
	error: HleditErrorMetadata,
): string {
	const lines = [
		"The atomic batch was rejected; no content was written.",
		`Reason: ${error.message}`,
		`Error code: ${error.code}`,
	];
	// [喵喵喵]: I/O 原文含操作阶段与系统错误码，不能只存 details 或被通用摘要替代。
	if (error.code === "io" && error.rawMessage) {
		lines.push(`Diagnostic: ${error.rawMessage}`);
		if (isReplacementSharingConflict(error.rawMessage)) {
			lines.push("Wait for concurrent file access to finish, or identify the holder before retrying. Changing anchors or proof_id cannot release the file-sharing conflict. Do not blindly retry or fall back to a non-atomic overwrite; the tool does not retry automatically.");
		}
	}
	if (isIntegerAtLeast(result.failed, 0)) {
		lines.push(`Failed item: ${fileChangeReference(result.failed)}`);
	}
	appendStaleAnchorDetails(lines, error.staleAnchors);
	appendRemaps(lines, result, error.staleAnchors);
	if (error.code === "stale") {
		appendCurrentAnchorContext(lines, error.currentAnchors);
		if (error.currentRevision && error.currentAnchors && !error.currentAnchors.truncated && !error.currentAnchors.lines.some((line) => line.textTruncated)) {
			lines.push("Review this current snapshot before submitting a new batch. It covers only the displayed span; reread any other required ranges and use the returned proof_id and current anchors. The tool does not retry automatically.");
		} else {
			lines.push(staleReadInstruction(result, context));
		}
	}
	if (error.code === "source_changed_before_commit") {
		lines.push(staleReadInstruction(result, context));
	}
	appendInsufficientReadProofRecovery(lines, result, context, error);
	return lines.join("\n");
}

function appendApplyWarnings(lines: string[], result: Record<string, unknown>): void {
	if (!Array.isArray(result.warnings)) {
		return;
	}
	const warnings = result.warnings.filter((warning): warning is string => typeof warning === "string");
	if (warnings.length === 0) {
		return;
	}
	lines.push("Warnings:", ...warnings.map((warning) => `- ${localizeApplyWarning(warning)}`));
}

function formatApplyResult(result: Record<string, unknown>): string {
	if (result.contentChanged === false) {
		const lines = ["No changes were needed; the original anchors are still valid."];
		appendApplyWarnings(lines, result);
		return lines.join("\n");
	}
	const editsApplied = result.editsApplied as number;
	const changeLabel = editsApplied === 1 ? "change" : "changes";
	const lines = [`Applied ${editsApplied} ${changeLabel}; line delta: ${lineDeltaSummary(result)}.`];
	appendApplyWarnings(lines, result);
	return lines.join("\n");
}

// 从内部 canonical changes 复算 CLI 必须返回的 editDeltas。物理输出顺序 = boundary（恒等于
// oldStart-1）升序；同一 boundary 上 insert 的空区间 oldEnd 更小，因此 (oldStart, oldEnd)
// 双键升序即可精确复现 CLI sortEditsForRebuild 的顺序。改动 CLI 排序或 delta 语义
// 属于协议升级，必须两侧同步。
type PlannedOutput = HleditEditDelta & { reference: string; lines: string[] };
function expectedBatchEditDeltas(changes: FileChangeParams["changes"]): PlannedOutput[] | undefined {
	const deltas: PlannedOutput[] = [];
	for (const [index, change] of changes.entries()) {
		const output = { reference: fileChangeReference(index), lines: change.lines };
		if (isInsertChange(change)) {
			const line = lineFromAnchor(change.anchor);
			if (line === undefined) return undefined;
			const oldStart = change.operation === "insert_before" ? line : line + 1;
			deltas.push({ ...output, oldStart, oldEnd: oldStart - 1, delta: change.lines.length });
			continue;
		}
		const start = lineFromAnchor(change.start_anchor);
		const end = lineFromAnchor(change.end_anchor);
		if (start === undefined || end === undefined || end < start) return undefined;
		const replacementCount = change.lines.length;
		deltas.push({ ...output, oldStart: start, oldEnd: end, delta: replacementCount - (end - start + 1) });
	}
	return deltas.sort((left, right) => left.oldStart - right.oldStart || left.oldEnd - right.oldEnd);
}

// editDeltas 驱动证据重映射与锚点更名，必须与请求可精确互推；对不上时按不兼容
// 成功响应处理（outcome_unknown），宁可多一轮重读也不用可疑数据平移证据。
function editDeltasMatchRequest(deltas: HleditEditDelta[], changes: FileChangeParams["changes"] | undefined, expected: PlannedOutput[] | undefined): boolean {
	if (!changes) return true;
	if (!expected || expected.length !== deltas.length) return false;
	return expected.every((delta, index) =>
		deltas[index]!.oldStart === delta.oldStart &&
		deltas[index]!.oldEnd === delta.oldEnd &&
		deltas[index]!.delta === delta.delta,
	);
}

function parseApplySuccess(
	parsed: Record<string, unknown> | null,
	context: ApplyResultContext,
	outputs: PlannedOutput[] | undefined,
): { editDeltas: HleditEditDelta[]; updatedAnchorSpans: BatchAnchorContext[] } | undefined {
	if (parsed?.ok !== true || !isRawRevision(parsed.revision)) return undefined;
	if (typeof parsed.editsApplied !== "number" || !Number.isSafeInteger(parsed.editsApplied) || parsed.editsApplied < 0) return undefined;
	if (context.changes && parsed.editsApplied !== context.changes.length) return undefined;
	if (typeof parsed.contentChanged !== "boolean") return undefined;
	if (parsed.warnings !== undefined && (!Array.isArray(parsed.warnings) || !parsed.warnings.every((warning) => typeof warning === "string"))) return undefined;
	// bundled CLI 恒输出 linesAdded/linesDeleted（无 omitempty）；delta 总和是同一份
	// 统计的另一投影，二者不一致即内部矛盾。
	if (!isIntegerAtLeast(parsed.linesAdded, 0) || !isIntegerAtLeast(parsed.linesDeleted, 0)) return undefined;
	const editDeltas = parseEditDeltas(parsed.editDeltas);
	if (!editDeltas || editDeltas.length !== parsed.editsApplied) return undefined;
	if (editDeltas.reduce((sum, delta) => sum + delta.delta, 0) !== parsed.linesAdded - parsed.linesDeleted) return undefined;
	if (!editDeltasMatchRequest(editDeltas, context.changes, outputs)) return undefined;
	// 产出 span必须与 editDeltas 换算出的非空产出区间逐项对应：窗口是 evidence 合并与
	// 模型正文的直接来源，对不上就不能当成功结果消费。
	const spans = parseUpdatedAnchorSpans(parsed.updatedAnchorSpans);
	if (!spans) return undefined;
	const producedRanges = producedLineRangesFromEditDeltas(editDeltas).filter((range) => range.end >= range.start);
	if (spans.length !== producedRanges.length) return undefined;
	if (!spans.every((span, index) =>
		span.offset === producedRanges[index]!.start &&
		span.desiredLimit === producedRanges[index]!.end - producedRanges[index]!.start + 1,
	)) return undefined;
	return { editDeltas, updatedAnchorSpans: spans };
}

function invalidApplyResponseText(): string {
	return `The bundled hledit returned an incompatible batch response. The write outcome is unknown; the file may have changed. Do not retry the original request; call read first. Expected a complete rejection response or ok:true, a valid revision, boolean contentChanged, editsApplied and editDeltas consistent with the request, line-count statistics, and updatedAnchorSpans matching the produced ranges.\n\n${HLEDIT_INSTALL_HINT}`;
}

function outcomeUnknownText(run: HleditRun): string {
	const rawDiagnostic = [run.stdout.trimEnd(), run.stderr.trimEnd()].filter(Boolean).join("\n");
	const recoveryFilesRetained = rawDiagnostic.includes("recovery files were retained");
	// [喵喵喵]: 恢复路径是人工找回数据的依据，不能按普通错误预算截断；子进程输出已有总上限。(2026-09-24)
	const diagnostic = recoveryFilesRetained ? rawDiagnostic : rawDiagnostic.slice(0, 800);
	const lines = [
		"The hledit write outcome is unknown; the file may already have changed. Do not retry the original request.",
		// [喵喵喵]: 保留恢复文件时目标可能已不存在，重读会失败并诱导模型凭记忆重建文件。(2026-09-24)
		recoveryFilesRetained
			? "The target may be missing or replaced: the original content is in the recovery file and the new content is in the replacement candidate listed below. Do not recreate or overwrite the target; report these paths to the user and let them decide how to restore it."
			: "Call read to reread the target file first.",
	];
	if (diagnostic) {
		lines.push(`Diagnostic: ${diagnostic}${diagnostic.length < rawDiagnostic.length ? "…" : ""}`);
	}
	return lines.join("\n");
}

function formatApplyRunText(
	run: HleditRun,
	context: ApplyResultContext,
	parsed: Record<string, unknown> | null,
	applySuccessValid: boolean,
	applyError: HleditErrorMetadata | undefined,
): string {
	const text = run.stdout.trimEnd() || run.stderr.trimEnd();
	if (run.exitCode !== 0) {
		return run.started === false ? text || HLEDIT_INSTALL_HINT : outcomeUnknownText(run);
	}
	if (!text || !parsed) {
		return invalidApplyResponseText();
	}
	if (parsed.ok === false) {
		return applyError ? formatApplyFailureResult(parsed, context, applyError) : invalidApplyResponseText();
	}
	return applySuccessValid ? formatApplyResult(parsed) : invalidApplyResponseText();
}

function extractCliSummary(parsed: Record<string, unknown> | null): Record<string, unknown> {
	if (!parsed) {
		return {};
	}

	const summary: Record<string, unknown> = {};
	for (const key of ["firstChangedLine", "lastChangedLine", "linesAdded", "linesDeleted", "editsApplied", "checked", "contentChanged"] as const) {
		const value = parsed[key];
		if (typeof value === "number" || typeof value === "boolean") {
			summary[key] = value;
		}
	}
	if (Array.isArray(parsed.warnings) && parsed.warnings.every((warning) => typeof warning === "string")) {
		summary.warnings = parsed.warnings.map(localizeApplyWarning);
		summary.rawWarnings = parsed.warnings;
	}
	if (isRawRevision(parsed.revision)) summary.revision = parsed.revision;
	if (isRawRevision(parsed.currentRevision)) summary.currentRevision = parsed.currentRevision;
	return summary;
}

export function applyFileChangesResult(run: HleditRun, context: ApplyResultContext = {}): TextResult {
	const parsed = parseRunObject(run);
	// [喵喵喵]: outputs 供成功校验与紧凑回包共用；expectedBatchEditDeltas 单次 apply 只计算一次。
	const outputs = context.changes ? expectedBatchEditDeltas(context.changes) : undefined;
	const success = run.exitCode === 0 ? parseApplySuccess(parsed, context, outputs) : undefined;
	const applyError = parsed ? parseApplyErrorMetadata(parsed, context) : undefined;
	// [喵喵喵]: 退出码 0 不证明零写入；只有完整拒绝回包才能保留旧 proof，其余异常回包必须失效证据。
	const disposition: HleditDisposition =
		run.exitCode !== 0
			? run.started === false
				? "unavailable"
				: "outcome_unknown"
			: success
				? "succeeded"
				: applyError
					? "rejected"
					: "outcome_unknown";
	// [喵喵喵]: 成功协议先完整校验，再决定显示形式；回退不保留隐藏且未经文本比对的证据。
	const postEditContext = success ? formatPostEditContext(success.updatedAnchorSpans, outputs) : undefined;
	if (success && postEditContext) success.updatedAnchorSpans = postEditContext.spans;
	const text = formatApplyRunText(run, context, parsed, success !== undefined, applyError);
	const anchorText = parsed?.contentChanged === false ? undefined : postEditContext?.text;
	return {
		content: [{ type: "text", text: anchorText ? `${text}\n\n${anchorText}` : text }],
		details: {
			disposition,
			...(context.path ? { path: context.path } : {}),
			...extractCliSummary(parsed),
			...success,
			...(postEditContext ? { postEditContext: { truncated: postEditContext.truncated } } : {}),
			...(applyError ? { error: applyError } : {}),
		},
	};
}
