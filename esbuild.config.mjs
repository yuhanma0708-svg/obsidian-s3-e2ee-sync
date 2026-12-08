import { execSync } from 'node:child_process';

// The CLI inherits the terminal handles and needs no background esbuild service.
execSync([
  'npm exec --offline -- esbuild src/main.ts',
  '--bundle --platform=browser --format=cjs --target=es2020 --outfile=main.js',
  '--external:obsidian --external:electron "--external:@codemirror/*" "--external:@lezer/*"',
].join(' '), { stdio: 'inherit' });
