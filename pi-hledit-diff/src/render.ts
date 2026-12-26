import type { AgentToolResult, KeybindingHints, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { getCapabilities, hyperlink, stripTerminalSequences, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseChangePreview, type VerifiedChangePreview } from "./change-preview.ts";
import {
	renderStandaloneDiff,
	type DiffSummaryStats,
	type HleditRenderComponent,
	type HleditRenderTheme,
} from "./diff-renderer.ts";
import { displayReadPath } from "./display-path.ts";
import { fileChangeLineRanges } from "./file-changes.ts";
import { normalizeToolPath } from "./read-args.ts";
import { skippedWindows } from "./read-windows.ts";
import { parseUpdatedAnchorSpans, type BatchAnchorContext } from "./post-edit-context.ts";
import { createHighlightedTextCache, escapeTerminalControls } from "./syntax-highlight.ts";
import { renderTextSpans, truncatePlainText, type TextSpan } from "./render-text.ts";
import { isRecord, type HleditErrorMetadata, type HleditReadLine, type HleditToolKind, type TextResult } from "./result.ts";

export type RenderComponent = HleditRenderComponent;
export type RenderTheme = HleditRenderTheme;
type RenderResult = AgentToolResult<TextResult["details"]>;

type ToolRenderContextLike = {
	keyText?: KeybindingHints["keyText"];
	args?: unknown;
	isError?: boolean;
	cwd?: string;
	lastComponent?: unknown;
	isPartial?: boolean;
	executionStarted?: boolean;
	expanded?: boolean;
};

function statusDotSpan(theme: RenderTheme, context: ToolRenderContextLike): TextSpan {
	const text = context.isPartial ? "◐ " : "● ";
	const color = context.isPartial ? (context.executionStarted === false ? "muted" : "accent")
		: context.isError ? "error" : "success";
	return { text, render: (value) => theme.fg(color, value) };
}

const renderComponentKeys = new WeakMap<object, readonly unknown[]>();

function reuseComponent(
	lastComponent: unknown,
	key: readonly unknown[],
	create: () => RenderComponent,
): RenderComponent {
	if (isRecord(lastComponent)) {
		const cached = renderComponentKeys.get(lastComponent);
		if (cached && cached.length === key.length && cached.every((value, index) => Object.is(value, key[index]))) {
			return lastComponent as RenderComponent;
		}
	}
	const created = create();
	renderComponentKeys.set(created, key);
	return created;
}

type AnchoredSourceLine = {
	anchor: string;
	content: string;
};

function formatLineRange(first: number | undefined, last: number | undefined): string | undefined {
	if (first === undefined && last === undefined) return undefined;
	const start = first ?? last;
	const end = last ?? first;
	return start === end ? String(start) : `${start}-${end}`;
}

// 最终组件持有宽度缓存，避免子组件命中后仍重复扫描整段 ANSI 输出。
// [喵喵喵]: 消除历史工具结果在同宽重绘时的线性重复布局 (2026-07-15)
function component(renderLines: (width: number) => string[], onInvalidate?: () => void): RenderComponent {
	let cachedWidth: number | undefined;
	let cachedLines: string[] | undefined;
	return {
		render(width: number) {
			const safeWidth = Math.max(0, Math.floor(width));
			if (cachedLines && cachedWidth === safeWidth) return cachedLines;
			const lines = renderLines(safeWidth);
			cachedWidth = safeWidth;
			cachedLines = lines;
			return lines;
		},
		invalidate() {
			cachedWidth = undefined;
			cachedLines = undefined;
			onInvalidate?.();
		},
	};
}

function getText(result: RenderResult): string {
	const first = result.content[0];
	return first?.type === "text" ? first.text : "";
}

function pathFromContext(context: ToolRenderContextLike): string | undefined {
	const args = isRecord(context.args) ? context.args : {};
	if (typeof args.path !== "string") return undefined;
	try {
		return normalizeToolPath(args.path);
	} catch {
		// [喵喵喵]: 执行失败的路径仍须可展示，不能在渲染错误时再次抛出解析异常。
		return args.path;
	}
}

function linkedToolPath(styledPath: string, path: string, context: ToolRenderContextLike): string {
	if (typeof context.cwd !== "string") return styledPath;
	try {
		if (!getCapabilities().hyperlinks) return styledPath;
		return hyperlink(styledPath, pathToFileURL(resolve(context.cwd, path)).href);
	} catch {
		return styledPath;
	}
}

function readRequestRange(args: unknown): string | undefined {
	const input = isRecord(args) ? args : {};
	if (Array.isArray(input.windows)) {
		return input.windows.flatMap((window) => isRecord(window) && typeof window.offset === "number" && typeof window.limit === "number"
			? [formatLineRange(window.offset, window.offset + window.limit - 1)] : []).join(",");
	}
	const offset = typeof input.offset === "number" ? input.offset : undefined;
	const limit = typeof input.limit === "number" ? input.limit : undefined;
	return offset === undefined && limit === undefined ? undefined
		: formatLineRange(offset ?? 1, limit === undefined ? undefined : (offset ?? 1) + limit - 1);
}

function fitReadPath(path: string, width: number): string {
	if (visibleWidth(path) <= width) return path;
	const parts = path.split("/");
	for (let index = 1; index < parts.length; index++) {
		const tail = `…/${parts.slice(index).join("/")}`;
		if (visibleWidth(tail) <= width) return tail;
	}
	return truncatePlainText(parts.at(-1) || path, width);
}

type ReadHeading = {
	path?: string;
	range?: string;
	pattern?: string;
	summary?: string;
	notice?: string;
	noticeColor?: "warning" | "error";
};

export function renderReadHeading(heading: ReadHeading, theme: RenderTheme, context: ToolRenderContextLike): RenderComponent {
	const { path, range, pattern, summary, notice } = heading;
	const display = path ? displayReadPath(path, context.cwd) : "…";
	const filenameWidth = visibleWidth(display.split("/").at(-1) || display);
	const patternLabel = pattern === undefined ? "" : ` · ${escapeTerminalControls(JSON.stringify(pattern))}`;
	return component((width) => {
		if (width === 0) return [];
		const summaryLabel = summary ? ` · ${summary}` : "";
		const titleText = pattern === undefined ? "read" : width < 17 + filenameWidth + visibleWidth(summaryLabel) ? "search" : "search anchors";
		const titleWidth = visibleWidth(titleText) + 3;
		const summaryWidth = Math.max(0, width - titleWidth - 1);
		const suffix = truncatePlainText(summaryLabel, summaryWidth);
		const noticeLabel = notice ? ` · ${notice}` : "";
		const inlineNotice = titleWidth + 1 + visibleWidth(suffix + noticeLabel) <= width ? noticeLabel : "";
		const targetWidth = Math.max(0, width - titleWidth - visibleWidth(suffix + inlineNotice));
		const detailWidth = Math.max(0, targetWidth - filenameWidth);
		const rangeText = range ? truncatePlainText(`:${range}`, detailWidth) : "";
		const patternText = truncatePlainText(patternLabel, Math.max(0, detailWidth - visibleWidth(rangeText)));
		const pathWidth = Math.max(0, targetWidth - visibleWidth(rangeText + patternText));
		const noticeColor = heading.noticeColor ?? "warning";
		return [
			renderTextSpans([
				statusDotSpan(theme, context),
				{ text: `${titleText} `, render: (text) => theme.fg("toolTitle", theme.bold(text)) },
				{ text: fitReadPath(display, pathWidth), render: (text) => path
					? linkedToolPath(theme.fg("accent", text), path, context) : theme.fg("accent", text) },
				{ text: rangeText + patternText + suffix, render: (text) => theme.fg("muted", text) },
				{ text: inlineNotice, render: (text) => theme.fg(noticeColor, text) },
			], width, "…"),
			...(!inlineNotice && notice ? [theme.fg(noticeColor, truncatePlainText(notice, width))] : []),
		];
	});
}

export function renderReadCall(args: unknown, theme: RenderTheme, context: ToolRenderContextLike = {}): RenderComponent {
	return reuseComponent(context.lastComponent, ["read-call", args, theme, context.cwd, context.isPartial, context.executionStarted, Boolean(context.isError), context.expanded], () => {
		// [喵喵喵]: 完成后的标题由结果槽合并输出；返回空组件不占行，也不触发宿主 fallback。
		if (context.isPartial === false) return component(() => []);
		const pattern = isRecord(args) && typeof args.pattern === "string" ? args.pattern : undefined;
		return renderReadHeading({
			path: pathFromContext({ args }),
			range: pattern === undefined ? readRequestRange(args) : undefined,
			pattern,
		}, theme, context);
	});
}

function renderCompactReadResult(
	result: RenderResult,
	options: ToolRenderResultOptions,
	theme: RenderTheme,
	context: ToolRenderContextLike,
): RenderComponent {
	const { read, windowsRead } = result.details;
	const args = isRecord(context.args) ? context.args : {};
	const path = result.details.path ?? read?.path ?? windowsRead?.path ?? pathFromContext(context);
	const pattern = read?.requested.pattern ?? (typeof args.pattern === "string" ? args.pattern : undefined);
	const headingContext = { ...context, isPartial: options.isPartial, expanded: options.expanded };
	if (result.details.disposition !== "succeeded" || context.isError) {
		const conflict = result.details.disposition === "succeeded";
		const heading = renderReadHeading({
			path, pattern,
			notice: conflict
				? `状态不一致：${failureSummary(result)}`
				: `× ${readFailureSummary(result)}`,
			noticeColor: conflict ? "warning" : "error",
		}, theme, headingContext);
		return component((width) => width === 0 ? [] : [
			...heading.render(width),
			...(options.expanded ? getText(result).split(/\r?\n/).filter(Boolean).flatMap((line) => wrapTextWithAnsi(theme.fg("muted", escapeTerminalControls(line)), width)) : []),
		], () => heading.invalidate());
	}
	if (!read && !windowsRead) {
		return renderReadHeading({ path, pattern, notice: "缺少结构化读取结果；请重新读取目标文件" }, theme, headingContext);
	}
	const lines = windowsRead ? windowsRead.windows.flatMap((window) => window.lines) : read!.lines;
	const range = windowsRead
		? windowsRead.windows.flatMap((window) => window.lines.length ? [formatLineRange(window.lines[0]!.line, window.lines.at(-1)!.line)] : []).join(",")
		: formatLineRange(read!.actual.firstLine, read!.actual.lastLine);
	const totalLines = windowsRead?.totalLines ?? read!.actual.totalLines;
	const textTruncated = read?.textTruncated ?? lines.some((line) => line.textTruncated);
	const skipped = windowsRead ? skippedWindows(windowsRead) : [];
	const notice = [
		textTruncated ? "内容截断" : windowsRead?.truncated ? `续读 ${windowsRead.windows[0]!.nextOffset}` : undefined,
		skipped.length ? `跳过越界窗口 ${skipped.join(",")}` : undefined,
	].filter(Boolean).join(" · ") || undefined;
	const summary = pattern === undefined ? totalLines === 0 ? "空文件" : `${lines.length} 行`
		: read?.totalMatches === 0 ? "无匹配"
		: `全文匹配 ${read!.totalMatches} 行${lines.length === 0 ? " · 本页 0" : ""}`;
	const heading = renderReadHeading({ path, range: pattern === undefined ? range : undefined, pattern, summary, notice }, theme, headingContext);
	if (!options.expanded) return heading;

	const searchDetails = pattern === undefined ? undefined : [
		`${lines.length} 行（含上下文） / 共 ${totalLines} 行`,
		read!.requested.literal ? "字面匹配" : "正则匹配",
		read!.requested.ignoreCase ? "忽略大小写" : "区分大小写",
		`上下文 ±${read!.requested.context ?? 0} 行`,
		`从第 ${read!.requested.offset} 行开始`,
		`最多 ${read!.requested.limit} 行`,
	].join(" · ");
	const source = createAnchoredRowsComponent(lines, path, theme);
	return component((width) => width === 0 ? [] : [
		...heading.render(width),
		...(searchDetails ? wrapTextWithAnsi(theme.fg("muted", searchDetails), width) : []),
		...source.render(width),
		...(textTruncated ? wrapTextWithAnsi(theme.fg("warning", "源文件行内容已截断；调整读取范围无法恢复该行被省略的文本"), width) : []),
	], () => {
		heading.invalidate();
		source.invalidate();
	});
}

function createAnchoredSourceRowsComponent(
	lines: AnchoredSourceLine[],
	path: string | undefined,
	theme: RenderTheme,
	expandedRead = false,
): RenderComponent {
	const anchorWidth = lines.reduce((width, line) => Math.max(width, line.anchor.length), 0);
	const columns = expandedRead ? lines.map(({ anchor }) => {
		const [number, hash] = anchor.split("#");
		return { number: number!, hash: hash! };
	}) : undefined;
	const numberWidth = columns?.reduce((width, anchor) => Math.max(width, anchor.number.length), 0) ?? 0;
	const prefixWidth = anchorWidth + 4;
	const highlighter = createHighlightedTextCache(path);

	return component((width) => {
		if (lines.length === 0 || width === 0) return [];
		const contentWidth = Math.max(1, width - prefixWidth);
		const rendered: string[] = [];

		for (const [lineIndex, line] of lines.entries()) {
			const column = columns?.[lineIndex];
			const previous = columns?.[lineIndex - 1];
			if (column && previous && Number(column.number) > Number(previous.number) + 1) {
				const gap = formatLineRange(Number(previous.number) + 1, Number(column.number) - 1);
				rendered.push(theme.fg("dim", truncatePlainText(`  ⋯ 第 ${gap} 行未显示`, width)));
			}
			const highlighted = highlighter.highlight(line);
			const sourceRows = highlighted.width <= contentWidth
				? [highlighted.text]
				: wrapTextWithAnsi(highlighted.text, contentWidth);
			const wrapped = sourceRows.length > 0 ? sourceRows : [""];
			for (const [index, source] of wrapped.entries()) {
				const anchorText = index > 0 ? " ".repeat(anchorWidth)
					: column ? `${column.number.padStart(numberWidth, " ")} ${column.hash}`
					: line.anchor.padStart(anchorWidth, " ");
				const renderAnchor = (text: string) => index > 0 ? text : theme.fg("accent", text);
				rendered.push(width > prefixWidth
					? renderAnchor(anchorText) + theme.fg("dim", " │ ") + source
					: renderTextSpans([
						{ text: anchorText, render: renderAnchor },
						{ text: " │ ", render: (text) => theme.fg("dim", text) },
						{ text: stripTerminalSequences(source), render: (text) => highlighter.highlight({ content: text }).text },
					], width));
			}
		}
		return rendered;
	}, () => {
		highlighter.clear();
	});
}

function createAnchoredRowsComponent(
	lines: HleditReadLine[],
	path: string | undefined,
	theme: RenderTheme,
): RenderComponent {
	return createAnchoredSourceRowsComponent(
		lines.map((line) => ({ anchor: line.anchor, content: line.text })),
		path,
		theme,
		true,
	);
}

function failureReason(error: HleditErrorMetadata | undefined): string | undefined {
	// [喵喵喵]: I/O 的通用说明不足以区分缺失文件、权限拒绝等原因；仅显示层优先采用原始诊断。
	return (error?.code === "io" ? error.rawMessage?.trim() : undefined) || error?.message?.trim() || undefined;
}

function readFailureSummary(result: RenderResult): string {
	const { error, recoveryReadError } = result.details;
	const readError = error?.code === "proof_recovery_read_failed" ? recoveryReadError?.error : error;
	if (readError?.code === "io") {
		const reason = readError.ioKind === "permission_denied" ? "读取权限不足"
			: readError.ioKind === "not_found" || /^ENOENT\b/u.test(readError.rawMessage?.trim() ?? "") ? "目标不存在（ENOENT）" : undefined;
		if (reason) return error?.code === "proof_recovery_read_failed" ? `补读失败：${reason}` : reason;
	}
	return failureSummary(result);
}

function diagnosticLines(result: RenderResult): string[] {
	const lines = getText(result).split(/\r?\n/).filter(Boolean);
	if (lines[0]?.startsWith("File: ")) lines.shift();
	return lines;
}

function failureSummary(result: RenderResult): string {
	const rawLines = diagnosticLines(result);
	const first = rawLines[0] ?? "Tool execution failed.";
	const { error, recoveryReadError } = result.details;
	// [喵喵喵]: 补读失败的直接原因在内层；通用 proof 说明保留在展开正文，不遮住读取故障。
	const recoveryReason = error?.code === "proof_recovery_read_failed" ? failureReason(recoveryReadError?.error) : undefined;
	const structuredMessage = recoveryReason ? `补读失败：${recoveryReason}` : failureReason(error);
	const reasonLine = rawLines.find((line) => line.startsWith("Reason:") || line.startsWith("Message:"));
	const fallbackReason = reasonLine?.replace(/^(?:Reason|Message):\s*/, "") ?? rawLines[1];
	return escapeTerminalControls(structuredMessage ?? (fallbackReason ? `${first} ${fallbackReason}` : first));
}

function applyFailureSummary(result: RenderResult): string {
	const { disposition, error, recoveredReads } = result.details;
	if (error?.code === "proof_recovery_read_failed") return readFailureSummary(result);
	if (disposition === "rejected" && error?.code === "insufficient_read_proof") {
		const reason = error.anchorMismatchLine ? `第 ${error.anchorMismatchLine} 行锚点不符`
			: error.changeNumber ? `第 ${error.changeNumber} 项缺少读取证据` : "缺少读取证据";
		const ranges = recoveredReads?.map((page) => formatLineRange(page.actual?.firstLine, page.actual?.lastLine)).filter(Boolean);
		return ranges?.length ? `${reason} · 已补读 ${ranges.join("、")} 行` : reason;
	}
	if (disposition === "rejected" && error?.code === "invalid_proof_id") {
		if (error.proofIdIssue === "wrong_file") return "proof 属于另一个文件";
		if (error.proofIdIssue === "incomplete") return "proof_id 缺少序号";
		if (error.proofIdIssue === "unknown") return "proof_id 未知或已过期";
		return "缺少 proof_id";
	}
	if (disposition === "rejected" && error?.conflictingChanges) {
		return `第 ${error.conflictingChanges.join("、")} 项修改范围或插入位置冲突`;
	}
	// [喵喵喵]: prepareArguments 抛错时 Pi 只保留消息，details 为空；仅识别插件自己的参数诊断。
	if (!disposition || (disposition === "rejected" && error?.code === "invalid")) {
		const text = getText(result);
		const empty = /(?:^|\. )changes\[(\d+)\] \(insert_(?:before|after)\) requires a non-empty lines string\./.exec(text);
		if (empty) return `第 ${Number(empty[1]) + 1} 项为空插入`;
		const count = /(?:^|\. )changes\[(\d+)\] \(insert_(?:before|after)\) requires exactly one anchor in anchors\./.exec(text);
		if (count) return `第 ${Number(count[1]) + 1} 项插入只能用一个锚点`;
		const invalid = /(?:^|\. )changes\[(\d+)\]\.anchors\[\d+\]: invalid anchor /.exec(text);
		if (invalid) return `第 ${Number(invalid[1]) + 1} 项锚点格式错误`;
	}
	return failureSummary(result);
}

function renderApplyFailure(result: RenderResult, expanded: boolean, theme: RenderTheme): RenderComponent {
	const rawLines = expanded ? diagnosticLines(result) : [];
	const { disposition, error, recoveredReads, proofId } = result.details;
	const summary = expanded ? "" : applyFailureSummary(result);
	const reviewReady = disposition === "rejected" && proofId && (
		(error?.code === "insufficient_read_proof" && recoveredReads?.length) ||
		(error?.code === "stale" && error.currentAnchors && !error.currentAnchors.truncated && error.currentAnchors.lines.every((line) => !line.textTruncated))
	);
	// [喵喵喵]: 只有编辑工具能声明写入状态；成功回包与宿主错误标记冲突时，不推断“未写入”。
	const statusConflict = disposition === "succeeded";
	const writeOutcomeUnknown = disposition === "outcome_unknown";
	const label = statusConflict ? "! 状态不一致"
		: writeOutcomeUnknown ? "! 结果未知"
		: reviewReady ? "↳ 待复核（未写入）"
		: disposition === "unavailable" ? "× 未执行" : "× 未写入";
	const color = statusConflict || writeOutcomeUnknown || reviewReady ? "warning" : "error";
	return component((width) => {
		if (width <= 0) return [];
		if (!expanded) {
			return [theme.fg(color, truncatePlainText(`${label} · ${summary}`, width))];
		}
		return rawLines.flatMap((line, index) => wrapTextWithAnsi(
			theme.fg(index === 0 ? color : "muted", `${index === 0 ? label + " ·" : " "} ${escapeTerminalControls(line)}`), width,
		));
	});
}

export function renderHleditCall(
	kind: HleditToolKind,
	args: unknown,
	theme: RenderTheme,
	context: ToolRenderContextLike = {},
): RenderComponent {
	if (kind !== "apply_file_changes") return renderReadCall(args, theme, context);
	return reuseComponent(context.lastComponent, ["call", kind, args, theme, context.cwd, context.isPartial, context.executionStarted, Boolean(context.isError)], () => {
		const input = isRecord(args) ? args : {};
		const path = typeof input.path === "string" ? normalizeToolPath(input.path) : undefined;
		const changes = Array.isArray(input.changes) ? input.changes : undefined;
		const range = fileChangeLineRanges(changes);
		const operationCount = changes?.length;
		const titleText = "apply changes";
		const escapedPath = path ? escapeTerminalControls(path) : undefined;
		const suffixText = operationCount === undefined ? undefined : `（${operationCount} 项操作）`;
		return component((width) => {
			return [renderTextSpans([
				statusDotSpan(theme, context),
				{ text: `${titleText} `, render: (text) => theme.fg("toolTitle", theme.bold(text)) },
				{ text: escapedPath || "…", render: (text) => path && escapedPath
					? linkedToolPath(theme.fg("accent", text), path, context) : theme.fg("dim", text) },
				{ text: path && escapedPath && range ? `:${range}` : "", render: (text) => theme.fg("warning", text) },
				{ text: suffixText ?? "", render: (text) => theme.fg("muted", text) },
			], width)];
		});
	});
}

export function renderReadAnchorsResult(
	result: RenderResult,
	options: ToolRenderResultOptions,
	theme: RenderTheme,
	context: ToolRenderContextLike,
): RenderComponent {
	return reuseComponent(
		context.lastComponent,
		["read", result.content, result.details, options.expanded, Boolean(options.isPartial), Boolean(context.isError), pathFromContext(context), readRequestRange(context.args), isRecord(context.args) ? context.args.pattern : undefined, context.cwd, theme],
		() => options.isPartial ? component(() => []) : renderCompactReadResult(result, options, theme, context),
	);
}

function successfulChangeSummary(result: RenderResult, theme: RenderTheme, width: number): string {
	if (result.details.contentChanged === false) {
		const edits = typeof result.details.editsApplied === "number" ? result.details.editsApplied : undefined;
		const checked = edits === undefined ? "无需修改" : `无需修改 • 已检查 ${edits} 项操作`;
		return renderTextSpans([
			{ text: "✓ ", render: (text) => theme.fg("success", text) },
			{ text: checked, render: (text) => theme.fg("toolOutput", text) },
		], width);
	}
	const edits = typeof result.details.editsApplied === "number" ? result.details.editsApplied : undefined;
	const first = typeof result.details.firstChangedLine === "number" ? result.details.firstChangedLine : undefined;
	const last = typeof result.details.lastChangedLine === "number" ? result.details.lastChangedLine : undefined;
	const added = typeof result.details.linesAdded === "number" ? result.details.linesAdded : undefined;
	const deleted = typeof result.details.linesDeleted === "number" ? result.details.linesDeleted : undefined;
	const pieces: TextSpan[] = [
		{ text: "✓ ", render: (text) => theme.fg("success", text) },
		{ text: edits === undefined ? "修改已应用" : `已应用 ${edits} 项修改`, render: (text) => theme.fg("toolOutput", text) },
	];
	const range = formatLineRange(first, last);
	if (range) pieces.push({ text: ` • 第 ${range} 行`, render: (text) => theme.fg("muted", text) });
	if (added !== undefined || deleted !== undefined) {
		pieces.push(
			{ text: ` +${added ?? 0}`, render: (text) => theme.fg("toolDiffAdded", text) },
			{ text: ` -${deleted ?? 0}`, render: (text) => theme.fg("toolDiffRemoved", text) },
		);
	}
	return renderTextSpans(pieces, width);
}

type ApplyRenderDetails = {
	changePreview: VerifiedChangePreview | undefined;
	updatedAnchorSpans: BatchAnchorContext[];
};

// [喵喵喵]: 宿主每轮 updateDisplay 都会重建组件；结构解析是纯函数，按 details
// 对象身份缓存复用。updateResult 会传入新的 details 对象，缓存随之自然失效。
const applyParsedDetailsCache = new WeakMap<object, ApplyRenderDetails>();

function parseApplyRenderDetails(details: Record<string, unknown>): ApplyRenderDetails {
	const changePreview = parseChangePreview(details.changePreview);
	return {
		changePreview,
		updatedAnchorSpans: parseUpdatedAnchorSpans(details.updatedAnchorSpans) ?? [],
	};
}
export function renderFileChangesResult(
	result: RenderResult,
	options: ToolRenderResultOptions,
	theme: RenderTheme,
	context: ToolRenderContextLike,
): RenderComponent {
	const expandKey = options.expanded ? undefined : context.keyText?.("app.tools.expand");
	return reuseComponent(
		context.lastComponent,
		["apply", result.content, result.details, options.expanded, Boolean(options.isPartial), Boolean(context.isError), pathFromContext(context), theme, expandKey],
		() => {
			if (options.isPartial) {
		return component((width) => [theme.fg("warning", truncatePlainText("正在应用锚点修改…", width, ""))]);
	}
	if (result.details.disposition !== "succeeded" || context.isError) {
		return renderApplyFailure(result, options.expanded, theme);
	}

	const path = (typeof result.details.path === "string" ? result.details.path : undefined) ?? pathFromContext(context);
	const diffWarning = typeof result.details.previewError === "string" ? result.details.previewError : undefined;
	let parsedDetails = applyParsedDetailsCache.get(result.details);
	if (!parsedDetails) {
		parsedDetails = parseApplyRenderDetails(result.details);
		applyParsedDetailsCache.set(result.details, parsedDetails);
	}
	const { changePreview } = parsedDetails;
	const writeWarnings = Array.isArray(result.details.warnings)
		? result.details.warnings.filter((warning): warning is string => typeof warning === "string")
		: [];
	const added = typeof result.details.linesAdded === "number" ? result.details.linesAdded : undefined;
	const deleted = typeof result.details.linesDeleted === "number" ? result.details.linesDeleted : undefined;
	const hasPreviewChange = changePreview?.lines.some((line) => line.kind === "add" || line.kind === "remove") === true;
	const summaryStats: DiffSummaryStats | undefined = changePreview && (changePreview.truncated || !hasPreviewChange) && added !== undefined && deleted !== undefined
		? { added, removed: deleted, completeHunks: false }
		: undefined;
	const diffComponent = changePreview ? renderStandaloneDiff(changePreview, path, options.expanded, theme, summaryStats, expandKey) : undefined;
	const changeBodyComponent = diffComponent ?? component((width) => {
		if (width === 0) return [];
		return [successfulChangeSummary(result, theme, width)];
	});

	const updatedAnchorSpans = parsedDetails.updatedAnchorSpans;
	const updatedAnchors = options.expanded
		? updatedAnchorSpans.flatMap((span) => span.lines.map((line) => ({ anchor: line.anchor, content: line.text })))
		: [];
	if (updatedAnchors.length === 0 && !diffWarning && writeWarnings.length === 0) return changeBodyComponent;
	const updatedAnchorRows = updatedAnchors.length > 0 ? createAnchoredSourceRowsComponent(updatedAnchors, path, theme) : undefined;
	const spanRanges = updatedAnchorSpans.map((span) => {
		const last = span.offset + span.desiredLimit - 1;
		return last === span.offset ? `第 ${span.offset} 行` : `第 ${span.offset}-${last} 行`;
	});
	const updatedAnchorHeading = spanRanges.length === 0
		? "更新后的锚点（产出区间）"
		: `更新后的锚点（产出区间：${spanRanges.join("、")}）`;
	const anchorSpanTruncated = updatedAnchorSpans.some((span) => span.truncated || span.lines.some((line) => line.textTruncated));
	return component((width) => {
		if (width === 0) return [];
		const lines = [...changeBodyComponent.render(width)];
		if (updatedAnchorRows) {
			lines.push(
				"",
				theme.fg("muted", theme.bold(truncatePlainText(updatedAnchorHeading, width, ""))),
				...updatedAnchorRows.render(width),
			);
			if (anchorSpanTruncated) {
				lines.push(theme.fg("warning", truncatePlainText("更新后的锚点 span 或行内容已截断；编辑前请重新读取所需范围", width, "")));
			}
		}
		if (diffWarning) {
			lines.push(theme.fg("warning", truncatePlainText(`差异警告：${escapeTerminalControls(diffWarning)}`, width, "")));
		}
		for (const warning of writeWarnings) {
			lines.push(theme.fg("warning", truncatePlainText(`写入警告：${escapeTerminalControls(warning)}`, width, "")));
		}
		return lines;
	}, () => {
		changeBodyComponent.invalidate();
		updatedAnchorRows?.invalidate();
			});
		},
	);
}
