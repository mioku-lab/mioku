#!/usr/bin/env node

import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..')
const REGISTRY = 'https://registry.npmjs.org'
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

const [, , command, ...argv] = process.argv

function fail(message) {
  console.error(`::error::${message}`)
  process.exit(1)
}

function option(name) {
  const index = argv.indexOf(`--${name}`)
  return index === -1 ? undefined : argv[index + 1]
}

function run(file, args, options = {}) {
  return execFileSync(file, args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options })
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function output(key, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`)
}

function summary(markdown) {
  console.log(markdown)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`)
}

// Only packages tracked by this repository: anything else under packages/ is a clone of its own repo.
function packages() {
  return run('git', ['ls-files', 'packages/*/package.json'])
    .split('\n')
    .filter(Boolean)
    .map((file) => ({ dir: dirname(file), manifest: readJson(join(ROOT, file)) }))
    .filter(({ manifest }) => !manifest.private && manifest.name?.startsWith('mioku'))
    .map(({ dir, manifest }) => ({ dir, name: manifest.name, version: manifest.version, manifest }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

function verify() {
  const tag = option('tag')
  if (!tag) fail('Missing --tag')

  const framework = readJson(join(ROOT, 'packages/mioku/package.json'))
  if (tag !== `v${framework.version}`) {
    fail(
      `Tag ${tag} does not match the framework version ${framework.version}: ` +
        `bump packages/mioku/package.json to ${tag.replace(/^v/, '')} or tag v${framework.version}`,
    )
  }

  if (process.env.ALLOW_BRANCH !== 'true') {
    const { status } = spawnSync('git', ['merge-base', '--is-ancestor', 'HEAD', 'origin/main'], { cwd: ROOT })
    if (status !== 0) {
      fail(`Tag ${tag} is not on origin/main; refusing to release. Merge to main first, or dispatch with skip_main_check`)
    }
  }

  console.log(`Tag ${tag} matches framework version ${framework.version}`)
}

function isPublished(name, version) {
  const spec = `${name}@${version}`
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const out = run('npm', ['view', spec, 'version', '--json', '--registry', REGISTRY]).trim()
      return out !== '' && out !== 'null' && out !== 'undefined'
    } catch (error) {
      const stderr = String(error.stderr ?? '')
      if (/E404|404 Not Found|is not in this registry|is not in the npm registry/i.test(stderr)) return false
      if (attempt === 3) fail(`Failed to query ${spec}: ${stderr.trim() || error.message}`)
      sleep(attempt * 2000)
    }
  }
  return false
}

function workspaceDeps(pkg) {
  const broken = []
  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    for (const [name, range] of Object.entries(pkg.manifest[field] ?? {})) {
      if (String(range).startsWith('workspace:')) broken.push(`${field}.${name}`)
    }
  }
  return broken
}

function missingBuild(pkg) {
  if (!(pkg.manifest.files ?? []).includes('dist')) return undefined
  const dist = join(ROOT, pkg.dir, 'dist')
  if (!existsSync(dist) || readdirSync(dist).length === 0) return `${pkg.dir}/dist is empty; build produced nothing`
  return undefined
}

function plan() {
  const out = option('out')
  const only = option('only')
  const skip = option('skip')
  const pending = []
  const table = ['| Package | Version | Status |', '| --- | --- | --- |']

  for (const pkg of packages()) {
    if (only && pkg.name !== only) continue
    if (skip && pkg.name === skip) continue

    if (!SEMVER.test(pkg.version)) fail(`${pkg.name} has invalid version ${pkg.version}`)

    const broken = workspaceDeps(pkg)
    if (broken.length > 0) fail(`${pkg.name} still uses workspace: for ${broken.join(', ')}`)

    if (isPublished(pkg.name, pkg.version)) {
      table.push(`| ${pkg.name} | ${pkg.version} | already published |`)
      continue
    }

    pending.push({ name: pkg.name, version: pkg.version, dir: pkg.dir })
    table.push(`| ${pkg.name} | ${pkg.version} | pending |`)
  }

  if (out) writeFileSync(resolve(ROOT, out), JSON.stringify(pending, null, 2))
  output('count', String(pending.length))
  summary(`### Publish plan\n\n${table.join('\n')}\n\n${pending.length} package(s) pending.\n`)
}

function readPlan() {
  const file = option('plan')
  if (!file) fail('Missing --plan')
  return readJson(resolve(ROOT, file))
}

function build() {
  const pending = readPlan()
  const buildable = []
  const skipped = []

  for (const pkg of pending) {
    const manifest = readJson(join(ROOT, pkg.dir, 'package.json'))
    if (manifest.scripts?.build) buildable.push({ ...pkg, manifest })
    else skipped.push(pkg)
  }

  if (buildable.length > 0) {
    // example and some packages reference workspace packages that are not in this repo,
    // so install with only the directories that actually need building.
    const rootFile = join(ROOT, 'package.json')
    const rootManifest = readJson(rootFile)
    const original = readFileSync(rootFile, 'utf8')
    const workspaces = [...new Set(['packages/mioku', ...buildable.map((pkg) => pkg.dir)])]

    let installStatus = 1
    try {
      writeFileSync(rootFile, `${JSON.stringify({ ...rootManifest, workspaces }, null, 2)}\n`)
      installStatus = spawnSync('bun', ['install', '--ignore-scripts'], { cwd: ROOT, stdio: 'inherit' }).status ?? 1
    } finally {
      writeFileSync(rootFile, original)
    }
    if (installStatus !== 0) fail('Dependency install failed')
  }

  const built = []
  const failed = []

  for (const pkg of buildable) {
    console.log(`\n==> Building ${pkg.name}`)
    const result = spawnSync('bun', ['run', 'build'], { cwd: join(ROOT, pkg.dir), stdio: 'inherit' })
    if (result.status === 0) built.push(pkg)
    else failed.push(pkg)
  }

  const lines = ['### Build', '', '| Package | Result |', '| --- | --- |']
  for (const pkg of built) lines.push(`| ${pkg.name} | built |`)
  for (const pkg of skipped) lines.push(`| ${pkg.name} | no build script |`)
  for (const pkg of failed) lines.push(`| ${pkg.name} | failed |`)
  summary(`${lines.join('\n')}\n`)

  if (failed.length > 0) {
    fail(`${failed.length} package(s) failed to build: ${failed.map((pkg) => pkg.name).join(', ')}`)
  }
}

function publish() {
  const pending = readPlan()
  if (pending.length === 0) {
    console.log('No packages to publish')
    return
  }

  for (const pkg of pending) {
    const missing = missingBuild({ dir: pkg.dir, manifest: readJson(join(ROOT, pkg.dir, 'package.json')) })
    if (missing) fail(missing)
  }

  const published = []
  const failed = []

  for (const pkg of pending) {
    console.log(`\n==> Publishing ${pkg.name}@${pkg.version}`)
    const distTag = pkg.version.includes('-') ? pkg.version.split('-')[1].split('.')[0] : 'latest'
    const args = ['publish', '--access', 'public', '--registry', REGISTRY, '--tag', distTag]
    if (process.env.GITHUB_ACTIONS === 'true') args.push('--provenance')

    const result = spawnSync('npm', args, {
      cwd: join(ROOT, pkg.dir),
      encoding: 'utf8',
      stdio: ['inherit', 'inherit', 'pipe'],
    })

    if (result.status === 0) {
      published.push(pkg)
      continue
    }

    const message = String(result.stderr ?? '')
      .trim()
      .split('\n')
      .filter((line) => /npm (error|ERR)/.test(line) && !/complete log of this run/i.test(line))
      .slice(-3)
      .join(' / ')
    console.error(result.stderr)
    failed.push({ ...pkg, reason: result.error?.message || message || `exit code ${result.status}` })
  }

  const lines = ['### npm publish', '', '| Package | Version | Result |', '| --- | --- | --- |']
  for (const pkg of published) lines.push(`| ${pkg.name} | ${pkg.version} | published |`)
  for (const pkg of failed) lines.push(`| ${pkg.name} | ${pkg.version} | failed: ${pkg.reason.replace(/\|/g, '\\|')} |`)
  summary(`${lines.join('\n')}\n`)

  if (failed.length > 0) {
    fail(`${failed.length} package(s) failed to publish: ${failed.map((pkg) => `${pkg.name}@${pkg.version}`).join(', ')}`)
  }
}

switch (command) {
  case 'verify':
    verify()
    break
  case 'plan':
    plan()
    break
  case 'build':
    build()
    break
  case 'publish':
    publish()
    break
  default:
    fail(`Unknown command ${command ?? ''}; expected verify, plan, build or publish`)
}
