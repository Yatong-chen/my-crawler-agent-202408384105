import "dotenv/config";
import { LlmClient, resolveLlmConfig } from "../core/llm.ts";

// 半个 emoji（高位代理后面没有低位代理）+ 半个低位代理 + 控制字符
const broken = `前文😀截断\uD83D后文\uDE00再后文\u0007结尾`;
const llm = new LlmClient(resolveLlmConfig({}));
let status = "";
try {
  const reply = await llm.chat([
    { role: "user", content: `请只回复两个字：收到。附带这段可能含坏字符的材料：${broken}` },
  ], { timeoutMs: 30_000 });
  status = `ok content=${JSON.stringify(String(reply.content ?? "").slice(0, 20))} finish=${String(reply.finishReason)}`;
  console.log(status);
  console.log(/收到/.test(String(reply.content ?? "")) ? "PASS 请求被网关正常受理" : "WARN 有回包但正文不含“收到”");
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.log(`FAIL 抛错：${message.slice(0, 160)}`);
}
