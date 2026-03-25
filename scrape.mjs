import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, 'data');
const USER_AGENT = 'reddit-scraper-script/1.0 (educational research)';
const DELAY_MS = 6000;
const RETRY_DELAY_MS = 120000;
const MAX_RETRIES = 5;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function fetchWithRetry(url, retries = MAX_RETRIES) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
      if (res.status === 429 || res.status >= 500) {
        const waitMs = RETRY_DELAY_MS * attempt;
        console.warn(`  HTTP ${res.status} attempt ${attempt}/${retries}, waiting ${waitMs / 1000}s...`);
        if (attempt < retries) { await sleep(waitMs); continue; }
        throw new Error(`Failed after ${retries} attempts: HTTP ${res.status}`);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
      return await res.json();
    } catch (err) {
      if (attempt < retries && (err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT' || err.message?.includes('fetch failed'))) {
        console.warn(`  Network error attempt ${attempt}/${retries}: ${err.message}, retrying...`);
        await sleep(RETRY_DELAY_MS);
        continue;
      }
      throw err;
    }
  }
}

function parsePost(raw, subreddit) {
  return {
    id: raw.id, subreddit,
    title: raw.title, selftext: raw.selftext || '',
    author: raw.author, score: raw.score,
    created_at: new Date(raw.created_utc * 1000).toISOString(),
    num_comments: raw.num_comments,
    permalink: raw.permalink, url: raw.url,
    flair: raw.link_flair_text || null,
  };
}

function flattenComments(children, postId, subreddit, depth = 0) {
  const comments = [];
  if (!children) return comments;
  for (const child of children) {
    if (child.kind !== 't1') continue;
    const d = child.data;
    comments.push({
      id: d.id, post_id: postId, subreddit,
      author: d.author, body: d.body || '',
      score: d.score,
      created_at: new Date(d.created_utc * 1000).toISOString(),
      parent_id: d.parent_id, depth,
    });
    if (d.replies?.data?.children) {
      comments.push(...flattenComments(d.replies.data.children, postId, subreddit, depth + 1));
    }
  }
  return comments;
}

async function scrapeSubreddit(subreddit) {
  const subDir = join(DATA_DIR, subreddit);
  mkdirSync(subDir, { recursive: true });

  const postsFile = join(subDir, 'posts.json');
  const commentsFile = join(subDir, 'comments.json');
  const progressFile = join(subDir, 'progress.json');

  // Step 1: Fetch posts
  let posts;
  if (existsSync(postsFile)) {
    posts = JSON.parse(readFileSync(postsFile, 'utf-8'));
    console.log(`  Loaded ${posts.length} posts from cache`);
  } else {
    posts = [];
    let after = null, page = 0;
    do {
      page++;
      let url = `https://www.reddit.com/r/${subreddit}/new.json?limit=100`;
      if (after) url += `&after=${after}`;
      console.log(`  Fetching posts page ${page}...`);
      const data = await fetchWithRetry(url);
      const pagePosts = data.data.children.map(c => parsePost(c.data, subreddit));
      posts.push(...pagePosts);
      after = data.data.after;
      console.log(`    Got ${pagePosts.length} (total: ${posts.length})`);
      if (after) await sleep(DELAY_MS);
    } while (after);
    writeFileSync(postsFile, JSON.stringify(posts, null, 2));
  }

  // Step 2: Fetch comments (with resume)
  const progress = existsSync(progressFile)
    ? JSON.parse(readFileSync(progressFile, 'utf-8'))
    : { completedPostIds: [], comments: [] };

  if (progress.done) {
    console.log(`  Comments already fully scraped`);
    const allComments = JSON.parse(readFileSync(commentsFile, 'utf-8'));
    return { posts, comments: allComments };
  }

  const completedSet = new Set(progress.completedPostIds);
  const allComments = [...progress.comments];
  const remaining = posts.filter(p => !completedSet.has(p.id));
  console.log(`  Comments: ${completedSet.size} done, ${remaining.length} remaining`);

  for (let i = 0; i < remaining.length; i++) {
    const post = remaining[i];
    const idx = completedSet.size + i + 1;
    console.log(`  [${idx}/${posts.length}] ${post.title.substring(0, 55)}...`);

    try {
      const url = `https://www.reddit.com/r/${subreddit}/comments/${post.id}.json`;
      const data = await fetchWithRetry(url);
      const comments = data[1]?.data?.children
        ? flattenComments(data[1].data.children, post.id, subreddit)
        : [];
      allComments.push(...comments);
      progress.completedPostIds.push(post.id);
      progress.comments = allComments;
      console.log(`    ${comments.length} comments`);

      if (idx % 10 === 0) {
        writeFileSync(progressFile, JSON.stringify(progress));
      }
    } catch (err) {
      console.error(`  ERROR: ${err.message} — saving progress`);
      writeFileSync(progressFile, JSON.stringify(progress));
      writeFileSync(commentsFile, JSON.stringify(allComments, null, 2));
      throw err;
    }

    if (i < remaining.length - 1) await sleep(DELAY_MS);
  }

  writeFileSync(commentsFile, JSON.stringify(allComments, null, 2));
  writeFileSync(progressFile, JSON.stringify({ done: true }));
  return { posts, comments: allComments };
}

// Main
const subreddits = process.argv.slice(2);
if (subreddits.length === 0) {
  console.error('Usage: node scrape.mjs <subreddit1> [subreddit2] ...');
  process.exit(1);
}

console.log(`=== Reddit Scraper — ${subreddits.length} subreddit(s) ===\n`);

for (const sub of subreddits) {
  console.log(`\n--- r/${sub} ---`);
  try {
    const { posts, comments } = await scrapeSubreddit(sub);
    console.log(`  Done: ${posts.length} posts, ${comments.length} comments\n`);
  } catch (err) {
    console.error(`  Failed r/${sub}: ${err.message}`);
    console.log('  Run again to resume.\n');
  }
}

console.log('\n=== All done ===');
