// The Output from AST Crawler (Currently Mocked)
const registry = {
  "/Users/saana/ripple/src/index.js": [
    "/Users/saana/ripple/src/router.js"
  ],
  "/Users/saana/ripple/src/router.js": [
    "/Users/saana/ripple/src/auth.js"
  ],
  "/Users/saana/ripple/src/auth.js": []
};

// Invert the Graph (The Impact Map)
const invertedGraph = {};

for (const file in registry) {
    invertedGraph[file] = [];
}

for (const file in registry) {
    const imports = registry[file];
    for (const dependency of imports) {
        invertedGraph[dependency].push(file);
    }
}

// 3. The Breadth-First Search (BFS) Algorithm
// CHANGED: It now accepts an array of changedFiles
function calculateBlastRadius(changedFiles) {
    const queue = [...changedFiles]; 
    const affectedFiles = new Set(); 

    while (queue.length > 0) {
        const currentFile = queue.shift(); 
        const impacted = invertedGraph[currentFile] || [];
        
        for (const file of impacted) {
            if (!affectedFiles.has(file)) {
                affectedFiles.add(file); 
                queue.push(file); 
            }
        }
    }

    return Array.from(affectedFiles); 
}

// 4. EXPORT THE FUNCTION (No hardcoded execution here!)
module.exports = { calculateBlastRadius };
