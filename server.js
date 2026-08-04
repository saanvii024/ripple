import 'dotenv/config';
import express from 'express';
import crypto from 'crypto';
import path from 'path';
import { Queue, Worker } from 'bullmq';
import { analyzeBlastRadius } from './ripple.js';

const app = express();
const PORT = process.env.PORT || 3000;
const GITHUB_SECRET = process.env.GITHUB_WEBHOOK_SECRET;
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const ENTRY_POINT = process.env.RIPPLE_ENTRY_POINT || './src/index.js';

const redisConfig = process.env.REDIS_URL
  ? { url: process.env.REDIS_URL }
  : { host: '127.0.0.1', port: 6379 };

const prQueue = new Queue('pr-blast-radius-queue', { connection: redisConfig });

// github api helpers
async function fetchPRDiff(prUrl) {
  const response = await fetch(prUrl, {
    headers: {
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      Accept: 'application/vnd.github.v3.diff',
    },
  });
  if (!response.ok) throw new Error(`api error: ${response.statusText}`);
  return response.text();
}

function extractChangedFiles(diffText) {
  const rootDir = process.cwd();
  return diffText
    .split('\n')
    .filter((line) => line.startsWith('+++ b/'))
    .map((line) => path.join(rootDir, line.replace('+++ b/', '').trim()));
}

async function postPRComment(commentsUrl, body) {
  const response = await fetch(commentsUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      Accept: 'application/vnd.github.v3+json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ body }),
  });
  if (!response.ok) throw new Error(`post error: ${response.statusText}`);
}

function buildCommentBody(affectedFiles) {
  if (affectedFiles.length === 0) {
    return `### 🌊 ripple report\n\n✅ **zero impact.** no downstream dependencies were broken. safe to merge!`;
  }

  const rootDir = process.cwd();
  let body = `### 🌊 ripple report\n\nchanges in this pr might break these dependent files:\n`;
  affectedFiles.forEach((file) => {
    body += `- \`${file.replace(`${rootDir}/`, '')}\`\n`;
  });
  return body;
}

// worker setup
const prWorker = new Worker(
  'pr-blast-radius-queue',
  async (job) => {
    const { prNumber, prUrl, commentsUrl } = job.data;
    console.log(`\n[worker] processing pr #${prNumber}...`);

    const diffText = await fetchPRDiff(prUrl);
    const changedFiles = extractChangedFiles(diffText);

    if (changedFiles.length === 0) {
      console.log(`[worker] no files changed. skipping.`);
      return;
    }

    const { affectedFiles } = analyzeBlastRadius(ENTRY_POINT, changedFiles);
    await postPRComment(commentsUrl, buildCommentBody(affectedFiles));

    console.log(`[worker] pr #${prNumber} completed.`);
  },
  { connection: redisConfig }
);

prWorker.on('failed', (job, err) => {
  console.log(`[redis] job ${job.id} failed: ${err.message}`);
});

// webhook route
app.use('/webhook', express.raw({ type: 'application/json' }));

function verifySignature(req, res, next) {
  const signature = req.headers['x-hub-signature-256'];
  if (!signature) return res.status(401).send('unauthorized');

  const hmac = crypto.createHmac('sha256', GITHUB_SECRET);
  const digest = 'sha256=' + hmac.update(req.body).digest('hex');

  const signatureBuffer = Buffer.from(signature);
  const digestBuffer = Buffer.from(digest);

  if (
    signatureBuffer.length !== digestBuffer.length ||
    !crypto.timingSafeEqual(signatureBuffer, digestBuffer)
  ) {
    return res.status(401).send('unauthorized');
  }
  next();
}

app.post('/webhook', verifySignature, async (req, res) => {
  const payload = JSON.parse(req.body.toString());
  const event = req.headers['x-github-event'];

  res.status(200).send('webhook securely received and queued.');

  if (event === 'pull_request' && ['opened', 'synchronize'].includes(payload.action)) {
    try {
      await prQueue.add(
        'analyze-pr',
        {
          prNumber: payload.pull_request.number,
          prUrl: payload.pull_request.url,
          commentsUrl: payload.pull_request.comments_url,
        },
        {
          attempts: 3,
          backoff: { type: 'exponential', delay: 2000 },
          removeOnComplete: true,
          removeOnFail: false,
        }
      );
    } catch (error) {
      console.error(`[api gateway] critical queue error:`, error);
    }
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 ripple server live on port ${PORT}`);
});
