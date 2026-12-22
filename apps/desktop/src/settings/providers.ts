// AI providers offered as one-click presets. Only the API address is preset:
// model names change too often to hard-code, so the model list is fetched
// from the provider (`ai_models`). Logos: @lobehub/icons-static-svg (MIT).
import claude from "@lobehub/icons-static-svg/icons/claude-color.svg?raw";
import deepseek from "@lobehub/icons-static-svg/icons/deepseek-color.svg?raw";
import doubao from "@lobehub/icons-static-svg/icons/doubao-color.svg?raw";
import gemini from "@lobehub/icons-static-svg/icons/gemini-color.svg?raw";
import kimi from "@lobehub/icons-static-svg/icons/kimi-color.svg?raw";
import lmstudio from "@lobehub/icons-static-svg/icons/lmstudio.svg?raw";
import ollama from "@lobehub/icons-static-svg/icons/ollama.svg?raw";
import openai from "@lobehub/icons-static-svg/icons/openai.svg?raw";
import openrouter from "@lobehub/icons-static-svg/icons/openrouter.svg?raw";
import qwen from "@lobehub/icons-static-svg/icons/qwen-color.svg?raw";
import siliconflow from "@lobehub/icons-static-svg/icons/siliconcloud-color.svg?raw";
import zhipu from "@lobehub/icons-static-svg/icons/zhipu-color.svg?raw";

export interface Provider {
  id: string;
  name: { en: string; zh: string };
  url: string;
  /** Inline SVG markup; parts without their own colour follow the text colour. */
  logo: string;
}

/** Strip the fixed 1em size and let uncoloured paths inherit currentColor, so dark mode works. */
function svg(raw: string): string {
  const open = raw.slice(0, raw.indexOf(">"));
  const fixed = open.replace(/\s(width|height)="1em"/g, "") + (/\sfill=/.test(open) ? "" : ' fill="currentColor"');
  return fixed + raw.slice(open.length);
}

const p = (id: string, en: string, zh: string, url: string, logo: string): Provider => ({ id, name: { en, zh }, url, logo: svg(logo) });

export const PROVIDERS: Provider[] = [
  p("openai", "OpenAI", "OpenAI", "https://api.openai.com/v1", openai),
  p("claude", "Claude", "Claude", "https://api.anthropic.com/v1", claude),
  p("gemini", "Gemini", "Gemini", "https://generativelanguage.googleapis.com/v1beta/openai", gemini),
  p("deepseek", "DeepSeek", "DeepSeek", "https://api.deepseek.com", deepseek),
  p("qwen", "Qwen", "通义千问", "https://dashscope.aliyuncs.com/compatible-mode/v1", qwen),
  p("kimi", "Kimi", "Kimi", "https://api.moonshot.cn/v1", kimi),
  p("zhipu", "Zhipu GLM", "智谱 GLM", "https://open.bigmodel.cn/api/paas/v4", zhipu),
  p("doubao", "Doubao", "豆包", "https://ark.cn-beijing.volces.com/api/v3", doubao),
  p("siliconflow", "SiliconFlow", "硅基流动", "https://api.siliconflow.cn/v1", siliconflow),
  p("openrouter", "OpenRouter", "OpenRouter", "https://openrouter.ai/api/v1", openrouter),
  p("ollama", "Ollama", "Ollama", "http://localhost:11434/v1", ollama),
  p("lmstudio", "LM Studio", "LM Studio", "http://localhost:1234/v1", lmstudio),
];

/** Comparable form of a base URL: lower case, no trailing slash or /chat/completions. */
export function normalizeUrl(url: string): string {
  const u = url.trim().toLowerCase().replace(/\/+$/, "");
  return u.replace(/\/chat\/completions$/, "");
}

export function providerFor(url: string): Provider | undefined {
  const u = normalizeUrl(url);
  return u ? PROVIDERS.find((pr) => normalizeUrl(pr.url) === u) : undefined;
}

/** A server on this computer: no key needed. */
export function isLocalUrl(url: string): boolean {
  return /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(url.trim());
}
