// 用 esbuild 打包 worker + 测试代码, node 直接跑 (workerd 在 Android proot 不可用)
import { build } from 'esbuild';

await build({
  entryPoints: ['local-test/main.ts'],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  packages: 'external',
  outfile: 'local-test/.build/main.mjs',
  logLevel: 'warning',
});
console.log('built → local-test/.build/main.mjs');

await import('./.build/main.mjs');