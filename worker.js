require('dotenv').config();
const { Worker } = require('bullmq');
const path = require('path');
const { calculateBlastRadius } = require('./blast.js');

const GITHUB_TOKEN = process.env.GITHUB_TOKEN;

// --- HELPER FUNCTIONS (Moved from server.js) ---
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
  for (const line of lines) {
    if (line.startsWith('+++ b/')) {
      const filename = line.replace('+++ b/', '').trim();
      files.push(`/Users/saana/ripple/${filename}`);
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
// -----------------------------------------------

console.log('👷 Ripple Worker Engine booting up. Waiting for jobs in Redis...');

// 1. Initialize the Worker to listen to the exact same queue name
// 1. Initialize the Worker with an explicit connection
const worker = new Worker('pr-blast-radius-queue', async job => {
  const { prNumber, prUrl, commentsUrl } = job.data;
  console.log(`\n[WORKER] ⚙️ Processing PR #${prNumber}...`);

  try {
    // 2. Do the heavy lifting
    const diffText = await fetchPRDiff(prUrl);
    const changedFiles = extractChangedFiles(diffText);
    
    if (changedFiles.length === 0) {
      console.log(`[WORKER] No JS files changed. Skipping.`);
      return; 
    }

    const brokenFiles = calculateBlastRadius(changedFiles);
    
    if (brokenFiles.length === 0) {
      console.log(`[WORKER] No dependencies broken. Safe to merge.`);
      return;
    }

    // 3. Format & Post
    let commentBody = `### 🌊 Ripple: AST Blast Radius Report\n\nChanges in this PR might break these dependent files:\n`;
    brokenFiles.forEach(file => {
      const displayFile = file.replace('/Users/saana/ripple/', '');
      commentBody += `- \`${displayFile}\`\n`;
    });

    console.log(`[WORKER] Posting report to GitHub...`);
    await postPRComment(commentsUrl, commentBody);
    console.log(`[WORKER] ✅ PR #${prNumber} completed successfully!`);

  } catch (error) {
    console.error(`[WORKER] ❌ Execution failed for PR #${prNumber}:`, error.message);
    throw error; 
  }
}, {
  // NEW: Explicit connection object
  connection: {
    host: '127.0.0.1',
    port: 6379
  }
});

// 4. Global Error Listeners
worker.on('failed', (job, err) => {
  console.log(`[REDIS] Job ${job.id} has failed with error ${err.message}`);
});