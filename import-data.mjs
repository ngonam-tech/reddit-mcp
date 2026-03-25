import Database from 'better-sqlite3';
import { readFileSync, readdirSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, 'data');
const DB_PATH = join(__dirname, 'reddit-kb.db');

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');

// Create tables
db.exec(`
  CREATE TABLE IF NOT EXISTS posts (
    id TEXT PRIMARY KEY,
    subreddit TEXT NOT NULL,
    title TEXT,
    selftext TEXT,
    author TEXT,
    score INTEGER,
    num_comments INTEGER,
    created_at TEXT,
    permalink TEXT,
    url TEXT,
    flair TEXT
  );

  CREATE TABLE IF NOT EXISTS comments (
    id TEXT PRIMARY KEY,
    post_id TEXT REFERENCES posts(id),
    subreddit TEXT NOT NULL,
    author TEXT,
    body TEXT,
    score INTEGER,
    created_at TEXT,
    parent_id TEXT,
    depth INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_posts_subreddit ON posts(subreddit);
  CREATE INDEX IF NOT EXISTS idx_posts_score ON posts(score);
  CREATE INDEX IF NOT EXISTS idx_posts_created ON posts(created_at);
  CREATE INDEX IF NOT EXISTS idx_comments_post_id ON comments(post_id);
  CREATE INDEX IF NOT EXISTS idx_comments_subreddit ON comments(subreddit);
`);

// FTS5 tables (drop and recreate to rebuild)
db.exec(`DROP TABLE IF EXISTS posts_fts`);
db.exec(`DROP TABLE IF EXISTS comments_fts`);

db.exec(`
  CREATE VIRTUAL TABLE posts_fts USING fts5(
    id UNINDEXED, subreddit UNINDEXED, title, selftext, author, flair,
    tokenize='unicode61'
  );

  CREATE VIRTUAL TABLE comments_fts USING fts5(
    id UNINDEXED, post_id UNINDEXED, subreddit UNINDEXED, body, author,
    tokenize='unicode61'
  );
`);

// Prepared statements
const insertPost = db.prepare(`
  INSERT OR REPLACE INTO posts (id, subreddit, title, selftext, author, score, num_comments, created_at, permalink, url, flair)
  VALUES (@id, @subreddit, @title, @selftext, @author, @score, @num_comments, @created_at, @permalink, @url, @flair)
`);

const insertComment = db.prepare(`
  INSERT OR REPLACE INTO comments (id, post_id, subreddit, author, body, score, created_at, parent_id, depth)
  VALUES (@id, @post_id, @subreddit, @author, @body, @score, @created_at, @parent_id, @depth)
`);

const insertPostFts = db.prepare(`
  INSERT INTO posts_fts (id, subreddit, title, selftext, author, flair)
  VALUES (@id, @subreddit, @title, @selftext, @author, @flair)
`);

const insertCommentFts = db.prepare(`
  INSERT INTO comments_fts (id, post_id, subreddit, body, author)
  VALUES (@id, @post_id, @subreddit, @body, @author)
`);

// Scan data/ for subreddit directories
const subreddits = readdirSync(DATA_DIR, { withFileTypes: true })
  .filter(d => d.isDirectory())
  .map(d => d.name);

console.log(`Found ${subreddits.length} subreddit(s): ${subreddits.join(', ')}\n`);

let totalPosts = 0, totalComments = 0;

for (const sub of subreddits) {
  const postsFile = join(DATA_DIR, sub, 'posts.json');
  const commentsFile = join(DATA_DIR, sub, 'comments.json');

  if (!existsSync(postsFile)) {
    console.log(`Skipping ${sub}: no posts.json`);
    continue;
  }

  console.log(`Importing r/${sub}...`);

  // Import posts
  const posts = JSON.parse(readFileSync(postsFile, 'utf-8'));
  const insertPosts = db.transaction((posts) => {
    for (const p of posts) {
      insertPost.run(p);
      insertPostFts.run({
        id: p.id, subreddit: p.subreddit || sub,
        title: p.title || '', selftext: p.selftext || '',
        author: p.author || '', flair: p.flair || '',
      });
    }
  });

  // Add subreddit field if missing
  const postsWithSub = posts.map(p => ({ ...p, subreddit: p.subreddit || sub }));
  insertPosts(postsWithSub);
  console.log(`  ${posts.length} posts imported`);
  totalPosts += posts.length;

  // Import comments
  if (existsSync(commentsFile)) {
    const comments = JSON.parse(readFileSync(commentsFile, 'utf-8'));
    const insertComments = db.transaction((comments) => {
      for (const c of comments) {
        insertComment.run({ ...c, subreddit: c.subreddit || sub });
        insertCommentFts.run({
          id: c.id, post_id: c.post_id, subreddit: c.subreddit || sub,
          body: c.body || '', author: c.author || '',
        });
      }
    });
    insertComments(comments);
    console.log(`  ${comments.length} comments imported`);
    totalComments += comments.length;
  }
}

db.close();

console.log(`\n=== Import complete ===`);
console.log(`Total: ${totalPosts} posts, ${totalComments} comments`);
console.log(`Database: ${DB_PATH}`);
