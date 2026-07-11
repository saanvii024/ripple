require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const { Queue } = require('bullmq');

const app = express();
const PORT = process.env.PORT || 3000;
const GITHUB_SECRET = process.env.GITHUB_WEBHOOK_SECRET;

// 1. Initialize the BullMQ Queue with an explicit connection
const prQueue = new Queue('pr-blast-radius-queue', {
  connection: process.env.REDIS_URL
    ? { url: process.env.REDIS_URL }
    : {host: '127.0.0.1', port: 6379}
});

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

// 2. The API Gateway Route
app.post('/webhook', verifySignature, async (req, res) => {
  const payload = JSON.parse(req.body.toString());
  const event = req.headers['x-github-event'];

  // INSTANT EARLY RETURN: Acknowledge the webhook within milliseconds
  res.status(200).send('Webhook securely received and queued.');

  // Only enqueue valid PR events
  if (event === 'pull_request' && (payload.action === 'opened' || payload.action === 'synchronize')) {
    const prNumber = payload.pull_request.number;
    
    console.log(`\n[API GATEWAY] Received PR #${prNumber}. Routing to Message Queue...`);

    try {
      // 3. Drop the minimal required data onto the conveyor belt
      await prQueue.add('analyze-pr', {
        prNumber: prNumber,
        prUrl: payload.pull_request.url,
        commentsUrl: payload.pull_request.comments_url
      }, {
        attempts: 5,
        backoff: {
            type: 'exponential' ,
            delay: 2000
        },
        removeOnComplete: true,
        removeOnFail: false
        
      });
      
      console.log(`[API GATEWAY] ✅ PR #${prNumber} successfully enqueued.`);
    } catch (error) {
      console.error(`[API GATEWAY] ❌ Critical Queue Error:`, error);
    }
  }
});

app.listen(PORT, () => {
  console.log(`🚀 Ripple API Gateway (Producer) listening on port ${PORT}`);
});