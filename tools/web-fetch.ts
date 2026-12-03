import * as cheerio from 'cheerio';

export async function webFetch(url: string): Promise<string> {
    try {
        console.log(`  [Fetch] 正在抓取: ${url}`);
        const response = await fetch(url, {
            headers: { 
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
            },
            signal: AbortSignal.timeout(8000)
        });
        
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const html = await response.text();
        const $ = cheerio.load(html);
        
        // 1. 彻底删除所有垃圾节点（脚本、样式、导航、页眉页脚、侧边栏）
        $('script, style, nav, footer, header, aside, iframe, noscript, .nav, .footer, .header, .sidebar').remove();
        
        // 2. 尝试精准定位正文区（优先找 article, main, 或常见的正文 class）
        let content = $('article').text() || $('main').text() || $('.article-content').text() || $('.content').text();
        
        // 如果上面都没找到，就退而求其次，提取所有 <p> 标签里的文字（这招最管用，能避开大量排版废话）
        if (content.trim().length < 50) {
            content = $('p').map((_, el) => $(el).text()).get().join('\n');
        }
        
        // 3. 终极清洗：把连续的空白字符和换行全部压缩成单个空格或换行
        content = content.replace(/[\r\n]+/g, '\n').replace(/[ \t]+/g, ' ').trim();
        
        return content.substring(0, 1500); // 取前 1500 字
    } catch (error: any) {
        return `抓取失败: ${error.message}`;
    }
}