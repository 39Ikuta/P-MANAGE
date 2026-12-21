import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

test('Project navigation omits retired Triage and keeps the remaining project views', async () => {
  const bundle = await build({entryPoints:['src/project-pages.ts'],bundle:true,write:false,platform:'node',format:'esm'});
  const {projectPages} = await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
  assert.deepEqual(projectPages.map(([id])=>id),['overview','work','people','modules','labels','cycles','archive']);
});
