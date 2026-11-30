import { sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";

export type TextSpan = {
	text: string;
	render: (text: string) => string;
};

// [喵喵喵]: 仅裁剪已转义的纯文本；truncateToWidth 即使处理纯文本也会插入全量 SGR reset，清掉外层工具背景。
export function truncatePlainText(text: string, width: number, ellipsis = "…"): string {
	if (width <= 0) return "";
	if (visibleWidth(text) <= width) return text;
	const suffix = sliceByColumn(ellipsis, 0, width, true);
	return sliceByColumn(text, 0, width - visibleWidth(suffix), true) + suffix;
}

export function renderTextSpans(spans: TextSpan[], width: number, ellipsis = ""): string {
	if (width <= 0) return "";
	const text = spans.map((span) => span.text).join("");
	const suffix = visibleWidth(text) > width ? truncatePlainText(ellipsis, width, "") : "";
	let remaining = truncatePlainText(text, width - visibleWidth(suffix), "").length;
	let output = "";
	for (const span of spans) {
		if (!span.text) continue;
		const prefix = span.text.slice(0, remaining);
		remaining -= prefix.length;
		output += span.render(prefix + (remaining === 0 ? suffix : ""));
		if (remaining === 0) break;
	}
	return output;
}
