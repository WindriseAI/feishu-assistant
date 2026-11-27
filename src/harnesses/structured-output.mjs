/**
 * 纯函数工具：从模型文本回复中提取结构化 JSON 对象。
 * 归属 DP3 领域纯工具层，供 adapters.mjs 与 openai-compat-runner.mjs 单向依赖，消除模块环。
 */
export function extractStructuredFromText(text) {
  const str = String(text || '').trim();
  if (!str) return null;

  if (str.startsWith('{') && str.endsWith('}')) {
    try {
      const direct = JSON.parse(str);
      if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
        return direct;
      }
    } catch {
      // fall through
    }
  }

  const fenced = str.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    try {
      const obj = JSON.parse(fenced[1].trim());
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        return obj;
      }
    } catch {
      // fall through
    }
  }

  const lastBrace = str.lastIndexOf('}');
  if (lastBrace < 0) return null;
  for (let i = str.indexOf('{'); i >= 0 && i < lastBrace; i = str.indexOf('{', i + 1)) {
    const slice = str.slice(i, lastBrace + 1);
    try {
      const obj = JSON.parse(slice);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        return obj;
      }
    } catch {
      // continue scanning
    }
  }
  return null;
}
