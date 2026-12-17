import { copyFile, mkdir } from 'node:fs/promises';
import { build } from 'esbuild';

await Promise.all([
  mkdir('dist', { recursive: true }),
  mkdir('.netlify/functions-src', { recursive: true })
]);

await Promise.all([
  build({
    entryPoints: ['app.js'],
    bundle: true,
    format: 'esm',
    target: ['es2022'],
    outfile: 'dist/app.js'
  }),
  ...['index.html', 'style.css', 'catalog.json'].map(file => copyFile(file, 'dist/' + file)),
  copyFile('timecard.mjs', '.netlify/functions-src/timecard.mjs')
]);
