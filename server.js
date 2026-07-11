require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { Queue, Worker } = require('bullmq');
const { calculateBlastRadius } = require('./blast.js');

const app = express();
const PORT = process.env.PORT || 3000;
const GITHUB_SECRET = process.env.GITHUB_WEBHOOK_SECRET;
const GITHUB_TOKEN = process.env.GITHUB_TOKEN; // Remember to add this in Render!

// 1. Dynamic Redis Configuration (Fixes Trap 2)
const redisConfig = process.env.REDIS_URL 
  ? { url: process.env.REDIS_URL } 
  : { host: '127.0.0.1', port: 6379 };

const prQueue = new Queue('pr-blast-radius-queue', { connection: redisConfig });

// --- GITHUB HELPER FUNCTIONS ---
async function fetchPRDiff(prUrl) {
  const response = await fetch(prUrl, {
    method: 'GET',
    headers: {
      'Authorization': `Bearer ${GITHUB_TOKEN}`,
      'Accept': 'application/vnd.github.v3.diff'
    }
  });
  if (!response.ok) throw new Error(`API Error: ${response.statusText}`);
  return await response.text();
}

function extractChangedFiles(diffText) {
  const files = [];
  const lines = diffText.split('\n');
  const rootDir = process.cwd(); // Dynamically gets the current folder path (Fixes Trap 1)
  
  for (const line of lines) {
    if (line.startsWith('+++ b/')) {
      const filename = line.replace('+++ b/', '').trim();
      files.push(path.join(rootDir, filename));
    }
  }
  return files;
}

async function postPRComment(commentsUrl, body) {
  const response = await fetch(commentsUrl, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${GITHUB_TOKEN}`,
      'Accept': 'application/vnd.github.v3+json',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ body }) 
  });
  if (!response.ok) throw new Error(`Post Error: ${response.statusText}`);
}

// 2. The Background Worker Engine (Running inside the same free container)
const prWorker = new Worker('pr-blast-radius-queue', async job => {
  const { prNumber, prUrl, commentsUrl } = job.data;
  console.log(`\n[WORKER] ⚙️ Processing PR #${prNumber}...`);

  try {
    const diffText = await fetchPRDiff(prUrl);
    const changedFiles = extractChangedFiles(diffText);
    
    if (changedFiles.length === 0) {
      console.log(`[WORKER] No files changed. Skipping.`);
      return; 
    }

    const brokenFiles = calculateBlastRadius(changedFiles);
    
    if (brokenFiles.length === 0) {
      console.log(`[WORKER] No dependencies broken. Safe to merge.`);
      const successComment = `### 🌊 Ripple: AST Blast Radius Report\n\n✅ **Zero Impact.** No downstream dependencies were broken by these changes. Safe to merge!`;
      
      console.log(`[WORKER] Posting success report to GitHub...`);
      await postPRComment(commentsUrl, successComment);
      console.log(`[WORKER] ✅ Success PR #${prNumber} completed!`);
      return;
    }

    let commentBody = `### 🌊 Ripple: AST Blast Radius Report\n\nChanges in this PR might break these dependent files:\n`;
    brokenFiles.forEach(file => {
      // Remove the absolute path dynamically so the GitHub comment looks clean
      const displayFile = file.replace(`${process.cwd()}/`, '');
      commentBody += `- \`${displayFile}\`\n`;
    });

    console.log(`[WORKER] Posting report to GitHub...`);
    await postPRComment(commentsUrl, commentBody);
    console.log(`[WORKER] ✅ PR #${prNumber} completed successfully!`);

  } catch (error) {
    console.error(`[WORKER] ❌ Execution failed for PR #${prNumber}:`, error.message);
    throw error; 
  }
}, { connection: redisConfig });

prWorker.on('failed', (job, err) => {
  console.log(`[REDIS] Job ${job.id} has failed with error ${err.message}`);
});

// 3. The API Gateway Route
app.use('/webhook', express.raw({ type: 'application/json' }));

function verifySignature(req, res, next) {
  const signature = req.headers['x-hub-signature-256'];
  if (!signature) return res.status(401).send('Unauthorized');

  const hmac = crypto.createHmac('sha256', GITHUB_SECRET);
  const digest = 'sha256=' + hmac.update(req.body).digest('hex');

  const signatureBuffer = Buffer.from(signature);
  const digestBuffer = Buffer.from(digest);

  if (signatureBuffer.length !== digestBuffer.length || !crypto.timingSafeEqual(signatureBuffer, digestBuffer)) {
    return res.status(401).send('Unauthorized');
  }
  next();
}

app.post('/webhook', verifySignature, async (req, res) => {
  const payload = JSON.parse(req.body.toString());
  const event = req.headers['x-github-event'];

  res.status(200).send('Webhook securely received and queued.');

  if (event === 'pull_request' && (payload.action === 'opened' || payload.action === 'synchronize')) {
    const prNumber = payload.pull_request.number;
    
    try {
      await prQueue.add('analyze-pr', {
        prNumber: prNumber,
        prUrl: payload.pull_request.url,
        commentsUrl: payload.pull_request.comments_url
      }, {
        attempts: 3,
        backoff: { type: 'exponential' , delay: 2000 },
        removeOnComplete: true,
        removeOnFail: false
      });
    } catch (error) {
      console.error(`[API GATEWAY] ❌ Critical Queue Error:`, error);
    }
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 Unified Ripple Server live on port ${PORT}`);
});