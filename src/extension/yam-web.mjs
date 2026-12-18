import {
  resolveApiKey,
  searchWeb,
  fetchPage,
  formatSearchOutput,
  formatFetchOutput,
  latestUserQuestion,
} from '../web-search.mjs';

const SEARCH_SYNTAX =
  'query 支持搜索语法：site:example.com、-site:example.com、-广告、-"精确短语"、"精确短语"、lang:zh,en、after:2025-01-01、before:2026-06-01，可组合使用。';

const SEARCH_PARAMETERS = {
  type: 'object',
  properties: {
    query: { type: 'string', description: `搜索词。${SEARCH_SYNTAX}` },
    count: { type: 'number', minimum: 1, maximum: 50, description: '返回条数 1~50，默认 10；不影响单次调用计费' },
    need_content: {
      type: 'boolean',
      description: '是否同时返回每条结果的网页正文（会明显变长，默认 false，通常摘要就够用）',
    },
  },
  required: ['query'],
  additionalProperties: false,
};

const FETCH_PARAMETERS = {
  type: 'object',
  properties: {
    url: { type: 'string', description: '要抓取的 http/https 网页地址' },
  },
  required: ['url'],
  additionalProperties: false,
};

function requireApiKey() {
  const key = resolveApiKey();
  if (key) return key;
  throw new Error(
    '未配置 DeepSeek API Key：设置环境变量 DEEPSEEK_API_KEY，或在 Pi 里用 /login 登录 DeepSeek。' +
      'web_search/web_fetch 调用 DeepSeek Search 与 Fetch API，按成功请求计费（各 5 元 / 1000 次）。',
  );
}

export default function yamWebExtension(pi) {
  pi.registerTool({
    name: 'web_search',
    label: 'Web Search',
    description: `用 DeepSeek 搜索接口联网检索网页，返回标题、URL、日期和摘要。${SEARCH_SYNTAX}`,
    promptSnippet: '联网搜索网页，返回标题、URL、日期和摘要',
    promptGuidelines: [
      '需要最新信息或查证事实时用 web_search 联网搜索；要细读某条结果时用 web_fetch 抓取它的 URL，并在回答里引用来源 URL。',
    ],
    parameters: SEARCH_PARAMETERS,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const apiKey = requireApiKey();
      const needContent = params?.need_content === true;
      const { query, sources } = await searchWeb(
        {
          query: params?.query,
          count: params?.count,
          needContent,
          oriQuestion: latestUserQuestion(ctx?.sessionManager),
        },
        { apiKey, signal },
      );
      return {
        content: [{ type: 'text', text: formatSearchOutput({ query, sources, needContent }) }],
        details: {
          query,
          sources: sources.map(({ content, ...source }) => source),
        },
      };
    },
  });

  pi.registerTool({
    name: 'web_fetch',
    label: 'Web Fetch',
    description: '用 DeepSeek Fetch 接口抓取单个网页，返回标题和 Markdown 正文。',
    promptSnippet: '抓取网页正文（Markdown）',
    promptGuidelines: ['需要阅读某个网页全文时用 web_fetch 抓取它的 URL，引用时写出该 URL。'],
    parameters: FETCH_PARAMETERS,
    async execute(_toolCallId, params, signal) {
      const apiKey = requireApiKey();
      const page = await fetchPage({ url: params?.url }, { apiKey, signal });
      const { text, truncated } = formatFetchOutput(page);
      return {
        content: [{ type: 'text', text }],
        details: { url: page.url, title: page.title, truncated },
      };
    },
  });
}
