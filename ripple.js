import { parse } from '@babel/parser';
import fs from 'fs';
import path from 'path';

// extract local imports
function getLocalImports(absolutePath) {
  const code = fs.readFileSync(absolutePath, 'utf-8');
  const ast = parse(code, { sourceType: 'module' });

  const imports = [];
  for (const node of ast.program.body) {
    if (node.type === 'ImportDeclaration') {
      const importPath = node.source.value;
      if (importPath.startsWith('.')) {
        imports.push(path.resolve(path.dirname(absolutePath), importPath));
      }
    }
  }
  return imports;
}

// build dependency registry
function buildRegistry(entryPoint) {
  const registry = {};
  const visited = new Set();

  function crawl(absolutePath) {
    if (visited.has(absolutePath)) return;
    visited.add(absolutePath);

    let imports;
    try {
      imports = getLocalImports(absolutePath);
    } catch (err) {
      console.error(`[ripple] failed to parse ${absolutePath}: ${err.message}`);
      registry[absolutePath] = [];
      return;
    }

    registry[absolutePath] = imports;
    imports.forEach(crawl);
  }

  crawl(entryPoint);
  return registry;
}

// invert graph
function invertRegistry(registry) {
  const inverted = {};
  for (const file in registry) inverted[file] = [];

  for (const file in registry) {
    for (const dependency of registry[file]) {
      if (!inverted[dependency]) inverted[dependency] = [];
      inverted[dependency].push(file);
    }
  }
  return inverted;
}

// bfs traversal
function findAffectedFiles(invertedGraph, changedFiles) {
  const queue = [...changedFiles];
  const affected = new Set();

  while (queue.length > 0) {
    const current = queue.shift();
    const dependents = invertedGraph[current] || [];

    for (const file of dependents) {
      if (!affected.has(file)) {
        affected.add(file);
        queue.push(file);
      }
    }
  }
  return Array.from(affected);
}

// main pipeline
export function analyzeBlastRadius(entryPointString, changedFileStrings) {
  const entryPoint = path.resolve(entryPointString);
  const changedFiles = changedFileStrings.map((f) => path.resolve(f));

  const registry = buildRegistry(entryPoint);
  const invertedGraph = invertRegistry(registry);
  const affectedFiles = findAffectedFiles(invertedGraph, changedFiles);

  return {
    changedFiles,
    affectedFiles,
    totalAffected: affectedFiles.length,
  };
}
