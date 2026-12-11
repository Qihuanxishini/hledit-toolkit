import { getLanguageFromPath, highlightCode } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";

// [喵喵喵]: 受控简化 — 按规范化显示行的 UTF-16 长度限制同步高亮；边界：8,192 code units；
// 升级：预算内仍出现主线程卡顿 → 可中断高亮。超限仅降级着色，不截断正文。
const MAX_HIGHLIGHT_CODE_UNITS = 8_192;

type HighlightedText = {
	text: string;
	width: number;
};

function resolveLanguage(path: string | undefined): string | undefined {
	if (!path) return undefined;
	try {
		return getLanguageFromPath(path.replace(/^@/, ""));
	} catch {
		return undefined;
	}
}

// [喵喵喵]: 先可视化不可信文本的 C0/C1/DEL，再添加主题 ANSI；
// 只改变显示副本，原始内容仍用于 hash、proof 与写入。(2026-09-05)
export function escapeTerminalControls(text: string): string {
	return text.replace(/[\x00-\x1f\x7f-\x9f]/g, (character) => `\\x${character.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

function highlightText(normalized: string, language: string | undefined): string {
	if (!language || !normalized || normalized.length > MAX_HIGHLIGHT_CODE_UNITS) return normalized;
	try {
		return highlightCode(normalized, language)[0] ?? normalized;
	} catch {
		return normalized;
	}
}

// [喵喵喵]: 受控简化 — 按行内容缓存高亮，键为“语言 NUL 行文本”；LRU 同时受条数与字符串逻辑字节预算约束。
// 边界：宿主每轮 updateDisplay 重建组件，行对象身份缓存必然 miss，跨重建复用只能靠内容键。
// 升级：多语言大文件会话中仍现卡顿 → 按语言分组分代。
// 主题或语言可用性变化无法经参数感知（theme 是全局 Proxy，onThemeChange 单槽已被宿主占用），
// 以哨兵输出的前后比较作失效信号；漏检的极端情形只是颜色不刷新，下次失效自愈。
const MAX_CACHE_ENTRIES = 4096;
const MAX_CACHE_BYTES = 4 * 1024 * 1024;
const SENTINEL_TEXT = 'const s = 42; if (s) { f("x"); } // c';
const sentinelOutputs = new Map<string, string>();
type HighlightCacheEntry = { highlighted: HighlightedText; bytes: number };
const highlightedTextEntries = new Map<string, HighlightCacheEntry>();
let highlightedTextBytes = 0;

function removeHighlightEntry(key: string, entry: HighlightCacheEntry): void {
	highlightedTextEntries.delete(key);
	highlightedTextBytes -= entry.bytes;
}

function refreshHighlightCache(languageKey: string, language: string | undefined): void {
	const sentinel = highlightText(SENTINEL_TEXT, language);
	if (sentinelOutputs.get(languageKey) === sentinel) return;
	const prefix = `${languageKey}\0`;
	for (const [key, entry] of highlightedTextEntries) {
		if (key.startsWith(prefix)) removeHighlightEntry(key, entry);
	}
	sentinelOutputs.set(languageKey, sentinel);
}

type HighlightedTextCache = {
	highlight(line: { content: string }): HighlightedText;
	clear(): void;
};

export function createHighlightedTextCache(path: string | undefined): HighlightedTextCache {
	const language = resolveLanguage(path);
	const languageKey = language ?? "";
	refreshHighlightCache(languageKey, language);
	return {
		highlight(line: { content: string }): HighlightedText {
			const key = line.content.length <= MAX_HIGHLIGHT_CODE_UNITS ? `${languageKey}\0${line.content}` : undefined;
			const cached = key === undefined ? undefined : highlightedTextEntries.get(key);
			if (cached) {
				// LRU：命中后重插到末尾，超限时从最旧的键淘汰。
				highlightedTextEntries.delete(key!);
				highlightedTextEntries.set(key!, cached);
				return cached.highlighted;
			}
			const normalized = escapeTerminalControls(line.content.replace(/\t/g, "    "));
			let width: number | undefined;
			const highlighted: HighlightedText = {
				text: highlightText(normalized, language),
				// [喵喵喵]: diff 只取 text；读取布局首次访问 width 时才测量规范化纯文本，结果随缓存复用。
				get width() { return width ??= visibleWidth(normalized); },
			};
			if (key === undefined || normalized.length > MAX_HIGHLIGHT_CODE_UNITS) return highlighted;
			// [喵喵喵]: 按 UTF-16 每单元 2 字节计入键、惰性测宽保留的纯文本与 ANSI 文本；这是逻辑预算，不是堆内存实测值。
			const bytes = 2 * (key.length + normalized.length + highlighted.text.length);
			if (bytes > MAX_CACHE_BYTES) return highlighted;
			while (highlightedTextEntries.size >= MAX_CACHE_ENTRIES || highlightedTextBytes + bytes > MAX_CACHE_BYTES) {
				const [oldestKey, oldest] = highlightedTextEntries.entries().next().value!;
				removeHighlightEntry(oldestKey, oldest);
			}
			highlightedTextEntries.set(key, { highlighted, bytes });
			highlightedTextBytes += bytes;
			return highlighted;
		},
		clear(): void {
			// invalidate() 不区分宽度、主题与语言加载，统一重验一次哨兵；输出未变时内容缓存保留，
			// 布局重置由 component() 自身的行缓存负责。
			refreshHighlightCache(languageKey, language);
		},
	};
}
