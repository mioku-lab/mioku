const MARKDOWN_BLOCK = /(<MARKDOWN>[\s\S]*?<\/MARKDOWN>)/g;

/** 模型偶尔会把换行写成字面量 \n；只在普通正文里还原，Markdown 块保持原样。 */
export function normalizeLiteralNewlines(text: string): string {
  const value = String(text || "");
  if (!value.includes("\\n") && !value.includes("\\r\\n")) return value;
  if (value.includes("<MARKDOWN>") && !value.includes("</MARKDOWN>")) {
    return value;
  }
  return value
    .split(MARKDOWN_BLOCK)
    .map((part) =>
      part.startsWith("<MARKDOWN>") ? part : part.replace(/\\r\\n|\\n/g, "\n"),
    )
    .join("");
}
