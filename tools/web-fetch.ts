import * as cheerio from 'cheerio';

export async function webFetch(url: string): Promise<string> {
    try {
        console.log(`  [Fetch] 正在抓取: ${url}`);
        const response = await fetch(url, {
            headers: { 
                // 伪装成真实的浏览器，防止被简单的反爬拦截
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8'
            },
            signal: AbortSignal.timeout(8000) // 8秒超时控制，防止卡死
        });
        
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const html = await response.text();
        
        // 使用 cheerio 解析 DOM
        const $ = cheerio.load(html);
        
        // 1. 剥离无用噪音（脚本、样式、导航、页脚）
        $('script, style, nav, footer, header, aside, iframe, noscript').remove();
        
        // 2. 智能提取正文区（优先找 article, main 或者常见的正文 class）
        let text = $('article').text();
        if (text.length < 100) text = $('main').text();
        if (text.length < 100) text = $('.content, #content, .post, .article').text();
        if (text.length < 100) text = $('body').text(); // 兜底
        
        // 3. 格式化文本：去掉多余空格和换行
        text = text.replace(/[\r\n\t]+/g, '\n').replace(/ +/g, ' ').trim();
        
        // 返回前 2000 个字符（足够大模型总结核心内容了）
        return text.substring(0, 2000);
    } catch (error: any) {
        return `抓取失败: ${error.message}`;
    }
}