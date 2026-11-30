// core/index.ts
export class MinimalAgent {
    private tools: Map<string, Function> = new Map();

    // 插件注册
    registerTool(name: string, toolFn: Function) {
        this.tools.set(name, toolFn);
        console.log(`[Core] 工具已加载: ${name}`);
    }

    async run(query: string): Promise<any> {
        // 极简路由：如果包含 http，就用 fetch 抓取；否则用 search 搜索
        if (query.includes('http')) {
            const fetchTool = this.tools.get('web_fetch');
            if (fetchTool) return await fetchTool(query);
        } else {
            const searchTool = this.tools.get('web_search');
            if (searchTool) return await searchTool(query);
        }
        return { answer: "未找到合适的工具处理该请求。" };
    }
}