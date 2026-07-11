require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const { Queue, Worker } = require('bullmq'); // 1. Added Worker import

const app = express();
const PORT = process.env.PORT || 3000;
const GITHUB_SECRET = process.env.GITHUB_WEBHOOK_SECRET;

// Redis Connection configuration object shared by both Queue and Worker
const redisConfig = process.env.REDIS_URL 
  ? { url: process.env.REDIS_URL } 
  : { host: '127.0.0.1', port: 6379 };

// 2. Initialize the BullMQ Queue
const prQueue = new Queue('pr-blast-radius-queue', { connection: redisConfig });

// 3. Initialize the BullMQ Worker right here in the same process!
const prWorker = new Worker('pr-blast-radius-queue', async (job) => {
  const { prNumber, prUrl, commentsUrl } = job.data;
  console.log(`\n[WORKER ENGINE] Starting AST analysis for PR #${prNumber}...`);
  
  try {
    // -------------------------------------------------------------
    // PLACE YOUR AST PARSING AND CLAUDE AI API CALL LOGIC HERE
    // -------------------------------------------------------------
    console.log(`[WORKER ENGINE] AST parsing completed for PR #${prNumber}.`);
  } catch (workerError) {
    console.error(`[WORKER ENGINE] Error processing PR #${prNumber}:`, workerError);
    throw workerError; // Triggers BullMQ retry mechanisms
  }
}, { connection: redisConfig });

// Error listeners to prevent unhandled process crashes
prWorker.on('completed', (job) => console.log(`[WORKER ENGINE] ✅ Job ${job.id} done.`));
prWorker.on('failed', (job, err) => console.error(`[WORKER ENGINE] ❌ Job ${job.id} failed:`, err));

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
    console.log(`\n[API GATEWAY] Received PR #${prNumber}. Enqueueing...`);

    try {
      await prQueue.add('analyze-pr', {
        prNumber: prNumber,
        prUrl: payload.pull_request.url,
        commentsUrl: payload.pull_request.comments_url
      }, {
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: true,
        removeOnFail: false
      });
      console.log(`[API GATEWAY] ✅ PR #${prNumber} successfully enqueued.`);
    } catch (error) {
      console.error(`[API GATEWAY] ❌ Queue Error:`, error);
    }
  }
});

app.listen(PORT, () => {
  console.log(`🚀 Unified Ripple Server listening on port ${PORT}`);
});