import { homedir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";
import { escapeTerminalControls } from "./syntax-highlight.ts";
import type { TextResult } from "./result.ts";

export function displayReadPath(path: string, cwd: string | undefined): string {
	let display = path;
	if (isAbsolute(path)) {
		for (const [base, prefix] of [[cwd, ""], [homedir(), "~/"]] as const) {
			if (!base) continue;
			const local = relative(base, path);
			if (local && local !== ".." && !local.startsWith(`..${sep}`) && !isAbsolute(local) && prefix.length + local.length < display.length) {
				display = prefix + local;
			}
		}
	}
	return escapeTerminalControls(display.split(sep).join("/"));
}

// [喵喵喵]: 只在整次事务返回时标记文件，补读分页不重复输出，路径缩写不参与证据匹配。
export function withFileHeader(result: TextResult, cwd: string): TextResult {
	const { path, disposition, windowsRead, recoveredReads, error } = result.details;
	const [first, ...rest] = result.content;
	const preview = windowsRead || recoveredReads || error?.currentAnchors || error?.code === "source_line_truncated";
	if (!path || !first || (disposition !== "succeeded" && !preview)) return result;
	return { ...result, content: [{ ...first, text: `File: ${displayReadPath(path, cwd)}\n${first.text}` }, ...rest] };
}
