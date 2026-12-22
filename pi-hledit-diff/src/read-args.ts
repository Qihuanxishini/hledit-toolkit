import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { VERSION } from "@earendil-works/pi-coding-agent";

const legacy = VERSION.startsWith("1.10.");
const spaces = /[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g;

export const DEFAULT_READ_LIMIT = 2000;
export const DEFAULT_SEARCH_LIMIT = 100;
export const MAX_READ_LIMIT = 2000;
export const MAX_SEARCH_LIMIT = MAX_READ_LIMIT;
export const MAX_READ_WINDOWS = 8;
export const MAX_WINDOWS_BYTES = 96 * 1024;

export type SearchArgsParams = {
	path: string;
	pattern: string;
	offset?: number;
	limit?: number;
	context?: number;
	ignore_case?: boolean;
	literal?: boolean;
};

export type NormalizedReadRequest = {
	path: string;
	offset: number;
	limit: number;
};

// Search requests carry their dedicated CLI contract; they are never represented as reads.
export type NormalizedSearchRequest = {
	path: string;
	offset: number;
	limit: number;
	pattern: string;
	context?: number;
	ignoreCase?: boolean;
	literal?: boolean;
};

const narrowNoBreakSpace = "\u202f";

// [喵喵喵]: 与宿主 1.11 readCandidates 同一拼法顺序；file:// URL 逐段变换再写回 URL，避免解码后的分隔符改变路径。
function variants(value: string): string[] {
	const decomposed = value.normalize("NFD");
	return [value, value.replace(/ (AM|PM)\./gi, `${narrowNoBreakSpace}$1.`), decomposed, value.replace(/'/g, "’"), decomposed.replace(/'/g, "’")];
}

function forms(value: string): string[] {
	return [...variants(value), ...variants(value.replace(spaces, " "))];
}

function urlForms(href: string): string[] {
	let url: URL;
	let names: string[][];
	try {
		url = new URL(href);
		names = url.pathname.split("/").map((name) => forms(decodeURIComponent(name)));
	} catch {
		return [];
	}
	const changed = new Set<string>();
	for (let form = 1; form < names[0]!.length; form++) {
		if (names.every((name) => name[form] === name[0])) continue;
		const varied = new URL(url);
		varied.pathname = names.map((name) => encodeURIComponent(name[form]!).replace(/%3A/gi, ":")).join("/");
		changed.add(varied.href);
	}
	return [...changed];
}

function spellings(path: string): string[] {
	return path.startsWith("file://") ? [path, ...urlForms(path)] : forms(path);
}

export function normalizeToolPath(path: string, cwd?: string): string {
	if (legacy) return expandToolPath(path.replace(spaces, " ").replace(/^@/, ""));
	const written = expandToolPath(path);
	if (!cwd) return written;
	// [喵喵喵]: 仅在事务入口按宿主顺序选取已有拼法；证据、CLI 和自动补读复用选中的路径。
	const candidates = new Set<string>();
	for (const spelling of spellings(path)) candidates.add(expandToolPath(spelling));
	if (candidates.size === 1) return written;
	for (const candidate of candidates) {
		try { lstatSync(resolve(cwd, candidate)); return candidate; }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return candidate; }
	}
	return written;
}

function expandToolPath(cleaned: string): string {
	if (cleaned.startsWith("file://")) return fileURLToPath(cleaned);
	if (cleaned === "~") return homedir();
	if (cleaned.startsWith("~/") || (process.platform === "win32" && cleaned.startsWith("~\\"))) {
		return join(homedir(), cleaned.slice(2));
	}
	const msysDrive = cleaned.match(/^\/(?:mnt\/|cygdrive\/)?([A-Za-z])(?:\/(.*))?$/);
	if (process.platform === "win32" && !cleaned.includes("\\") && msysDrive) {
		return `${msysDrive[1]}:/${msysDrive[2] ?? ""}`;
	}
	return cleaned;
}

function toPositiveInteger(v: number | undefined): number | undefined {
	return v !== undefined && Number.isInteger(v) && v > 0 ? v : undefined;
}

function toNonNegativeInteger(v: number | undefined): number | undefined {
	return v !== undefined && Number.isInteger(v) && v >= 0 ? v : undefined;
}

function toBoundedLimit(v: number | undefined, fallback: number, maximum: number): number {
	const limit = toPositiveInteger(v);
	return limit === undefined ? fallback : Math.min(limit, maximum);
}

export function normalizeSearchRequest(params: SearchArgsParams, cwd?: string): NormalizedSearchRequest {
	const context = toNonNegativeInteger(params.context);
	return {
		path: normalizeToolPath(params.path, cwd),
		pattern: params.pattern,
		offset: toPositiveInteger(params.offset) ?? 1,
		limit: toBoundedLimit(params.limit, DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT),
		...(params.literal === true ? { literal: true } : {}),
		...(context !== undefined ? { context } : {}),
		...(params.ignore_case === true ? { ignoreCase: true } : {}),
	};
}

export function buildReadArgs(request: NormalizedReadRequest): string[] {
	return [
		"read-range",
		"--offset",
		String(request.offset),
		"--limit",
		String(request.limit),
		"--",
		request.path,
	];
}

export function buildSearchArgs(request: NormalizedSearchRequest): string[] {
	const args = [
		"search",
		"--offset",
		String(request.offset),
		"--limit",
		String(request.limit),
	];
	if (request.literal) args.push("--literal");
	if (request.context !== undefined) args.push("--context", String(request.context));
	if (request.ignoreCase) args.push("--ignore-case");
	args.push("--", request.path, request.pattern);
	return args;
}

// 分页与恢复使用普通 read；多窗口请求由 read_windows 独立表达。
export function formatReadWindow(window: Pick<NormalizedReadRequest, "offset" | "limit">): string {
	return `offset: ${window.offset}, limit: ${window.limit}`;
}

export function formatReadCall(path: string, window: Pick<NormalizedReadRequest, "offset" | "limit">): string {
	// [喵喵喵]: 只有 1.10 重新作为工具输入时需要保护字面 @ 和 Unicode 空白。
	const inputPath = !legacy ? path : /[\u00a0\u2000-\u200a\u202f\u205f\u3000]/.test(path)
		? pathToFileURL(path).href
		: path.startsWith("@") ? `@${path}` : path;
	return `read({ path: ${JSON.stringify(inputPath)}, ${formatReadWindow(window)} })`;
}

export type SuggestedReadWindow = {
	offset: number;
	limit: number;
	lastLine: number;
};

// 补读窗口：目标区间前后各留 2 行上下文，最少 12 行，并受 MAX_READ_LIMIT 约束。
// 插件实际执行的补读与给模型的补读建议必须共用这一份计算；两者不一致时，模型
// 按建议读完仍可能 proof 不足，多出一轮 apply 往返。
export function suggestedReadWindow(start: number, end: number): SuggestedReadWindow {
	const offset = Math.max(1, start - 2);
	const limit = Math.min(MAX_READ_LIMIT, Math.max(12, end - offset + 3));
	return { offset, limit, lastLine: offset + limit - 1 };
}
