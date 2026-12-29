/** 取模型输出里第一个 JSON 对象 */
export function extractJsonObject(text: string): unknown {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return undefined;
  return JSON.parse(match[0]);
}
