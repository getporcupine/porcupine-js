import { readFile } from 'node:fs/promises'
import { build } from 'esbuild'

const { version } = JSON.parse(await readFile(new URL('package.json', import.meta.url), 'utf8'))
const options = {
  entryPoints: ['src/index.ts'],
  bundle: true,
  target: 'es2020',
  define: { SDK_VERSION: JSON.stringify(version) },
}

await Promise.all([
  build({ ...options, format: 'esm', outfile: 'dist/index.js' }),
  build({
    ...options,
    format: 'iife',
    globalName: 'Porcupine',
    minify: true,
    outfile: 'dist/porcupine.js',
  }),
])
