import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import Database from 'better-sqlite3';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DB_PATH = process.env.DB_PATH || join(__dirname, 'reddit-kb.db');

const db = new Database(DB_PATH, { readonly: true });
db.pragma('journal_mode = WAL');

// --- Tool definitions ---

const TOOLS = [
  {
    name: 'search_posts',
    description: 'Search Reddit posts by keyword using full-text search. Returns matching posts with title, body snippet, score, and comment count.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search keywords (e.g. "ecommerce license", "tax UAE")' },
        subreddit: { type: 'string', description: 'Filter by subreddit name (optional)' },
        limit: { type: 'number', description: 'Max results (default 20, max 50)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'search_comments',
    description: 'Search Reddit comments by keyword. Returns matching comments with context (which post they belong to).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search keywords' },
        subreddit: { type: 'string', description: 'Filter by subreddit (optional)' },
        limit: { type: 'number', description: 'Max results (default 20, max 50)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_post',
    description: 'Get a specific post with all its comments. Use after finding a post via search.',
    inputSchema: {
      type: 'object',
      properties: {
        post_id: { type: 'string', description: 'The post ID' },
      },
      required: ['post_id'],
    },
  },
  {
    name: 'get_subreddit_stats',
    description: 'Get aggregate statistics for a subreddit: total posts/comments, top flairs, top authors, posts per month, date range.',
    inputSchema: {
      type: 'object',
      properties: {
        subreddit: { type: 'string', description: 'Subreddit name (optional — returns all if omitted)' },
      },
    },
  },
  {
    name: 'get_top_posts',
    description: 'Get the most popular posts, sorted by score or comment count. Can filter by subreddit and flair.',
    inputSchema: {
      type: 'object',
      properties: {
        subreddit: { type: 'string', description: 'Filter by subreddit (optional)' },
        sort_by: { type: 'string', enum: ['score', 'comments'], description: 'Sort by score or comment count (default: score)' },
        flair: { type: 'string', description: 'Filter by flair (e.g. "Advice Needed")' },
        limit: { type: 'number', description: 'Max results (default 20, max 50)' },
      },
    },
  },
  {
    name: 'list_subreddits',
    description: 'List all subreddits in the knowledge base with post and comment counts.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'ask_question',
    description: 'Ask a natural language question about the Reddit knowledge base. Automatically expands your question into multiple search queries, searches both posts and comments, and returns consolidated results. Best tool for open-ended questions like "what are the challenges of selling in UAE?" or "how does the Iran situation affect business?"',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'Natural language question in any language (English, Vietnamese, etc.)' },
        subreddit: { type: 'string', description: 'Filter by subreddit (optional)' },
      },
      required: ['question'],
    },
  },
];

// --- Tool handlers ---

function searchPosts({ query, subreddit, limit = 20 }) {
  limit = Math.min(limit || 20, 50);
  const ids = db.prepare('SELECT id FROM posts_fts WHERE posts_fts MATCH ? LIMIT 200').all(query).map(r => r.id);
  if (ids.length === 0) return [];

  const placeholders = ids.map(() => '?').join(',');
  let sql = `SELECT id, subreddit, title, substr(selftext, 1, 300) as body_snippet,
                    author, score, num_comments, created_at, flair, permalink
             FROM posts WHERE id IN (${placeholders})`;
  const params = [...ids];
  if (subreddit) { sql += ` AND subreddit = ?`; params.push(subreddit); }
  sql += ` ORDER BY score DESC LIMIT ?`;
  params.push(limit);
  return db.prepare(sql).all(...params);
}

function searchComments({ query, subreddit, limit = 20 }) {
  limit = Math.min(limit || 20, 50);
  const ids = db.prepare('SELECT id FROM comments_fts WHERE comments_fts MATCH ? LIMIT 200').all(query).map(r => r.id);
  if (ids.length === 0) return [];

  const placeholders = ids.map(() => '?').join(',');
  let sql = `SELECT c.id, c.post_id, c.subreddit, substr(c.body, 1, 400) as body_snippet,
                    c.author, c.score, c.created_at, c.depth,
                    p.title as post_title
             FROM comments c JOIN posts p ON p.id = c.post_id
             WHERE c.id IN (${placeholders})`;
  const params = [...ids];
  if (subreddit) { sql += ` AND c.subreddit = ?`; params.push(subreddit); }
  sql += ` ORDER BY c.score DESC LIMIT ?`;
  params.push(limit);
  return db.prepare(sql).all(...params);
}

function getPost({ post_id }) {
  const post = db.prepare('SELECT * FROM posts WHERE id = ?').get(post_id);
  if (!post) return { error: `Post ${post_id} not found` };
  const comments = db.prepare(
    'SELECT * FROM comments WHERE post_id = ? ORDER BY depth, score DESC'
  ).all(post_id);
  return { ...post, comments };
}

function getSubredditStats({ subreddit } = {}) {
  const where = subreddit ? 'WHERE subreddit = ?' : '';
  const params = subreddit ? [subreddit] : [];

  const postCount = db.prepare(`SELECT COUNT(*) as c FROM posts ${where}`).get(...params).c;
  const commentCount = db.prepare(`SELECT COUNT(*) as c FROM comments ${where}`).get(...params).c;

  const dateRange = db.prepare(`
    SELECT MIN(created_at) as earliest, MAX(created_at) as latest FROM posts ${where}
  `).get(...params);

  const topFlairs = db.prepare(`
    SELECT flair, COUNT(*) as count FROM posts ${where ? where + ' AND' : 'WHERE'} flair IS NOT NULL
    GROUP BY flair ORDER BY count DESC LIMIT 10
  `).all(...params);

  const topAuthors = db.prepare(`
    SELECT author, COUNT(*) as post_count, SUM(score) as total_score
    FROM posts ${where}
    GROUP BY author ORDER BY post_count DESC LIMIT 10
  `).all(...params);

  const postsByMonth = db.prepare(`
    SELECT substr(created_at, 1, 7) as month, COUNT(*) as count
    FROM posts ${where}
    GROUP BY month ORDER BY month
  `).all(...params);

  return { postCount, commentCount, dateRange, topFlairs, topAuthors, postsByMonth };
}

function getTopPosts({ subreddit, sort_by = 'score', flair, limit = 20 } = {}) {
  limit = Math.min(limit || 20, 50);
  const conditions = [];
  const params = [];

  if (subreddit) { conditions.push('subreddit = ?'); params.push(subreddit); }
  if (flair) { conditions.push('flair = ?'); params.push(flair); }

  const where = conditions.length > 0 ? 'WHERE ' + conditions.join(' AND ') : '';
  const order = sort_by === 'comments' ? 'num_comments' : 'score';

  const sql = `
    SELECT id, subreddit, title, substr(selftext, 1, 200) as body_snippet,
           author, score, num_comments, created_at, flair, permalink
    FROM posts ${where}
    ORDER BY ${order} DESC LIMIT ?
  `;
  params.push(limit);

  return db.prepare(sql).all(...params);
}

function listSubreddits() {
  return db.prepare(`
    SELECT p.subreddit,
           COUNT(DISTINCT p.id) as posts,
           (SELECT COUNT(*) FROM comments c WHERE c.subreddit = p.subreddit) as comments,
           MIN(p.created_at) as earliest,
           MAX(p.created_at) as latest
    FROM posts p
    GROUP BY p.subreddit
    ORDER BY posts DESC
  `).all();
}

// --- Keyword expansion for natural language queries ---

// Map of topic → related English search terms that appear in Reddit data
const KEYWORD_MAP = {
  // Geopolitics & impact
  'war': ['war', 'conflict', 'military', 'attack', 'bomb', 'missile'],
  'iran': ['iran', 'iranian', 'hormuz', 'strait'],
  'trump': ['trump', 'tariff', 'tariffs', 'trade war'],
  'sanction': ['sanction', 'sanctions', 'sanctioned'],
  'crisis': ['crisis', 'recession', 'downturn', 'slowdown', 'uncertain'],
  'situation': ['current situation', 'situation', 'impact', 'affected', 'disruption'],

  // Business topics
  'tax': ['tax', 'taxes', 'vat', 'corporate tax', 'tax free', 'income tax'],
  'license': ['license', 'licence', 'trade license', 'DED', 'freezone', 'free zone'],
  'ecommerce': ['ecommerce', 'e-commerce', 'online store', 'shopify', 'amazon', 'noon'],
  'marketing': ['marketing', 'ads', 'meta ads', 'google ads', 'social media', 'SEO', 'influencer'],
  'shipping': ['shipping', 'freight', 'logistics', 'delivery', 'courier', 'supply chain'],
  'investment': ['invest', 'investment', 'investor', 'funding', 'capital', 'budget'],
  'bank': ['bank', 'banking', 'account', 'payment', 'transfer'],
  'visa': ['visa', 'residency', 'golden visa', 'investor visa'],
  'rent': ['rent', 'lease', 'office', 'warehouse', 'coworking'],
  'hiring': ['hire', 'hiring', 'employee', 'salary', 'staff', 'labor'],
  'startup': ['startup', 'start up', 'founder', 'launch', 'bootstrap'],
  'restaurant': ['restaurant', 'cafe', 'cloud kitchen', 'food', 'F&B'],
  'salon': ['salon', 'barbershop', 'beauty', 'spa'],
  'cleaning': ['cleaning', 'laundry', 'maintenance'],
  'tech': ['tech', 'AI', 'software', 'app', 'SaaS', 'developer'],
  'real estate': ['real estate', 'property', 'airbnb', 'holiday home'],

  // Locations
  'dubai': ['dubai', 'JVC', 'marina', 'downtown', 'deira'],
  'abu dhabi': ['abu dhabi', 'masdar', 'ADGM'],
  'sharjah': ['sharjah', 'SHAMS'],
  'ajman': ['ajman'],

  // Vietnamese → English mappings
  'chiến tranh': ['war', 'conflict', 'military', 'current situation'],
  'ảnh hưởng': ['impact', 'affect', 'effect', 'disruption', 'current situation'],
  'thuế': ['tax', 'vat', 'corporate tax', 'tax free'],
  'giấy phép': ['license', 'trade license', 'freezone'],
  'bán hàng': ['sell', 'selling', 'sales', 'ecommerce', 'store', 'shop'],
  'thuận lợi': ['advantage', 'benefit', 'opportunity', 'easy', 'grow', 'profit'],
  'khó khăn': ['challenge', 'difficult', 'problem', 'struggle', 'issue', 'hard'],
  'vốn': ['capital', 'investment', 'budget', 'funding', 'money'],
  'khách hàng': ['customer', 'client', 'buyer', 'consumer'],
  'nhập hàng': ['import', 'sourcing', 'supplier', 'wholesale'],
  'quảng cáo': ['ads', 'advertising', 'marketing', 'meta ads', 'google ads'],
  'vận chuyển': ['shipping', 'delivery', 'freight', 'logistics'],
  'ngân hàng': ['bank', 'banking', 'account', 'transfer'],
  'thị trường': ['market', 'demand', 'opportunity', 'consumer'],
  'lợi nhuận': ['profit', 'margin', 'revenue', 'income'],
  'đối thủ': ['competitor', 'competition', 'competitive'],
  'nhân sự': ['employee', 'hire', 'staff', 'salary', 'team'],
  'pháp lý': ['legal', 'law', 'regulation', 'compliance', 'penalty'],
};

function expandQuestion(question) {
  const lower = question.toLowerCase();
  const searchTerms = new Set();

  // Match against keyword map
  for (const [trigger, terms] of Object.entries(KEYWORD_MAP)) {
    if (lower.includes(trigger)) {
      terms.forEach(t => searchTerms.add(t));
    }
  }

  // Also extract English words from the question directly (3+ chars)
  const englishWords = lower.match(/[a-z]{3,}/g) || [];
  const stopwords = new Set(['the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'can', 'has', 'have', 'how', 'what', 'when', 'where', 'why', 'does', 'will', 'about', 'this', 'that', 'with', 'from', 'they', 'been', 'some', 'would', 'there', 'their', 'which', 'could', 'other', 'into', 'more', 'also', 'than', 'them', 'very', 'just', 'should', 'these', 'each', 'make', 'like', 'any']);
  englishWords.forEach(w => {
    if (!stopwords.has(w)) searchTerms.add(w);
  });

  // If no terms found, use the whole question as-is
  if (searchTerms.size === 0) {
    return [question];
  }

  return [...searchTerms];
}

function askQuestion({ question, subreddit }) {
  const terms = expandQuestion(question);
  const ftsQuery = terms.map(t => `"${t.replace(/"/g, '')}"`).join(' OR ');
  const limit = 30;

  // Step 1: Find matching post IDs via FTS
  let postIds;
  try {
    postIds = db.prepare('SELECT id FROM posts_fts WHERE posts_fts MATCH ?').all(ftsQuery).map(r => r.id);
  } catch { postIds = []; }

  // Step 2: Get full post data
  let posts = [];
  if (postIds.length > 0) {
    const placeholders = postIds.map(() => '?').join(',');
    let sql = `SELECT id, subreddit, title, substr(selftext, 1, 400) as body_snippet,
                      author, score, num_comments, created_at, flair, permalink
               FROM posts WHERE id IN (${placeholders})`;
    const params = [...postIds];
    if (subreddit) { sql += ` AND subreddit = ?`; params.push(subreddit); }
    sql += ` ORDER BY score DESC LIMIT ?`;
    params.push(limit);
    posts = db.prepare(sql).all(...params);
  }

  // Step 3: Find matching comment IDs via FTS
  let commentIds;
  try {
    commentIds = db.prepare('SELECT id, post_id FROM comments_fts WHERE comments_fts MATCH ?').all(ftsQuery);
  } catch { commentIds = []; }

  // Step 4: Get full comment data
  let comments = [];
  if (commentIds.length > 0) {
    const cIds = commentIds.map(r => r.id);
    const placeholders = cIds.map(() => '?').join(',');
    let sql = `SELECT c.id, c.post_id, c.subreddit, substr(c.body, 1, 500) as body_snippet,
                      c.author, c.score, c.created_at, c.depth,
                      p.title as post_title
               FROM comments c JOIN posts p ON p.id = c.post_id
               WHERE c.id IN (${placeholders})`;
    const params = [...cIds];
    if (subreddit) { sql += ` AND c.subreddit = ?`; params.push(subreddit); }
    sql += ` ORDER BY c.score DESC LIMIT ?`;
    params.push(limit);
    comments = db.prepare(sql).all(...params);
  }

  return {
    question,
    expanded_keywords: terms,
    fts_query: ftsQuery,
    results: {
      posts_found: posts.length,
      comments_found: comments.length,
      posts,
      comments,
    },
  };
}

// --- MCP Server ---

const server = new Server(
  { name: 'reddit-kb', version: '1.0.0' },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  const handlers = {
    search_posts: searchPosts,
    search_comments: searchComments,
    get_post: getPost,
    get_subreddit_stats: getSubredditStats,
    get_top_posts: getTopPosts,
    list_subreddits: listSubreddits,
    ask_question: askQuestion,
  };

  const handler = handlers[name];
  if (!handler) {
    return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
  }

  try {
    const result = handler(args || {});
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  } catch (err) {
    return { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true };
  }
});

// Start
const transport = new StdioServerTransport();
await server.connect(transport);
