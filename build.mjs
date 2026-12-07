import { build } from 'esbuild'
const options = {
  entryPoints: ['src/index.ts'],
  bundle: true,
  target: 'es2020',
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
