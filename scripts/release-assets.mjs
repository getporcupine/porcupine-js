import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'

const npm = process.env.npm_execpath
assert(npm, 'Run this script with npm run release:assets')

const temp = await mkdtemp(join(tmpdir(), 'porcupine-browser-'))
try {
  const [pack] = JSON.parse(execFileSync(process.execPath, [
    npm, 'pack', '--json', '--pack-destination', temp,
  ], { encoding: 'utf8' }))
  const tarball = join(temp, pack.filename)
  execFileSync(process.execPath, [
    npm, 'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund',
    '--no-package-lock', '--prefix', temp, tarball,
  ], { stdio: 'inherit' })

  const consumer = join(temp, 'consumer.mts')
  await writeFile(consumer, `
import { createClient, initCloud, init, type BrowserClient } from '@getporcupine/browser'

const cloud: BrowserClient = initCloud('pc_ci_package_test')
const selfHosted: BrowserClient = init('pc_ci_package_test', { api_host: 'https://analytics.example.test' })
const selected = createClient('pc_ci_package_test', { builtInEvents: ['$pageview'], dom: { maskText: true } })
if (false) {
  // @ts-expect-error a selection is mandatory on the new client
  createClient('pc_ci_package_test', {})
}
for (const client of [cloud, selfHosted, selected]) {
  if (!client.capture('package_test')) throw new Error('SDK capture failed')
  client.disable()
}
console.log(import.meta.resolve('@getporcupine/browser/porcupine.js'))
`)
  execFileSync(process.execPath, [
    'node_modules/typescript/bin/tsc', '--strict', '--module', 'nodenext',
    '--lib', 'ES2020,DOM', consumer,
  ], { stdio: 'inherit' })
  const classicURL = execFileSync(process.execPath, [join(temp, 'consumer.mjs')], {
    encoding: 'utf8',
  }).trim()
  const classic = await readFile(fileURLToPath(classicURL))
  const browser = {}
  runInNewContext(classic.toString('utf8'), browser)
  assert.equal(typeof browser.Porcupine?.createClient, 'function')
  assert.equal(typeof browser.Porcupine?.init, 'function')
  assert.equal(typeof browser.Porcupine?.initCloud, 'function')

  await mkdir('release', { recursive: true })
  const asset = `release/porcupine-browser-${pack.version}`
  const integrity = createHash('sha384').update(classic).digest('base64')
  await Promise.all([
    copyFile(tarball, asset + '.tgz'),
    writeFile(asset + '.js', classic),
    writeFile(asset + '.js.sri', `sha384-${integrity}\n`),
  ])
  console.log(`Verified ${pack.name}@${pack.version} and wrote ${asset}.{tgz,js,js.sri}`)
} finally {
  await rm(temp, { recursive: true, force: true })
}
