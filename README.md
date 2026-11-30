# my-crawler-agent

一个使用 DeepSeek Chat API 的极简 TypeScript 终端对话 Agent。`tools/web-search.ts` 使用 `deepseek-flash` 模型，并通过 `deepseek_web_search` 服务端工具完成真实联网搜索。回答下方的“联网搜索”区域会列出引用来源的标题、站点、日期、链接和摘要。

## 环境

- Node.js 20+
- 项目根目录下的 `.env` 文件

`.env` 至少需要包含：

```dotenv
DEEPSEEK_API_KEY=你的密钥
```

## 运行

```sh
npm install
npm start
```

也可以直接运行：

```sh
npx tsx index.ts
```

启动后直接输入问题：

```text
你 › DeepSeek 是什么？
```

聊天命令：

- `/clear`：清空当前对话上下文。
- `/exit`、`quit` 或 `q`：退出。

类型检查：

```sh
npm run typecheck
```

## 结构

- `index.ts`：基于 `prompts` 的终端对话 TUI。
- `tools/web-search.ts`：读取 `.env`，调用 DeepSeek Chat API 的流式联网搜索，并整理来源与引用。
