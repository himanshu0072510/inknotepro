// Runs every InkNote suite against one headless Chrome and prints a summary table.
//
//   npm run dev -- --port 5175 --strictPort           # in another shell
//   google-chrome --headless=new --remote-debugging-port=9333 \
//     --user-data-dir=/tmp/inknote-chrome --password-store=basic about:blank
//   npm run test:e2e
//
// Env: APP_URL, CDP_PORT, OUT_DIR, PDF (sample PDF for the pdf/stress suites).
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'

const APP_URL = process.env.APP_URL || 'http://127.0.0.1:5175/'
const CDP_PORT = process.env.CDP_PORT || '9333'
const OUT_DIR = process.env.OUT_DIR || '/tmp/inknote-e2e'

const pdfCandidates = [process.env.PDF, '/tmp/opencode/letter.pdf', '/tmp/opencode/multipage.pdf'].filter(Boolean)
const pdf = pdfCandidates.find((p) => existsSync(p))

const suites = [
  ['e2e-ink', null],
  ['e2e-ink-quality', null],
  ['e2e-ink-live', null],
  ['e2e-touch', null],
  ['e2e-laser', null],
  ['e2e-erase', null],
  ['e2e-ruler', null],
  ['e2e-image', null],
  ['e2e-table-nav', null],
  ['e2e-table-ergo', null],
  ['e2e-select-transform', null],
  ['e2e-text-shape', null],
  ['e2e-library', null],
  ['e2e-durability', null],
  ['e2e-pdf', pdf ? null : 'needs PDF=<file>'],
  ['e2e-pdf-tools', null],
  ['e2e-stress', pdf ? null : 'needs PDF=<file>'],
  ['e2e-export-backup', null],
  ['e2e-pdf-vector', null],
  ['e2e-reading', null],
  ['e2e-night', null],
  ['e2e-tablet', null],
  ['e2e-fit', null],
  ['e2e-paper', null],
  ['e2e-polish', null],
]

const run = (name, extraEnv) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [`tests/${name}.mjs`], {
      env: { ...process.env, APP_URL, CDP_PORT, OUT_DIR, ...(pdf ? { PDF: pdf } : {}), ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    child.on('close', (code) => resolve({ code, out }))
  })

// Fail fast with actionable messages rather than seven confusing suite failures.
try {
  const res = await fetch(APP_URL, { signal: AbortSignal.timeout(4000) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
} catch (err) {
  console.error(`dev server not reachable at ${APP_URL} (${err.message})`)
  console.error('start it with:  npm run dev -- --port 5175 --strictPort')
  process.exit(2)
}
try {
  await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`, { signal: AbortSignal.timeout(4000) })
} catch (err) {
  console.error(`no Chrome debugging port on ${CDP_PORT} (${err.message})`)
  console.error('start one with:  google-chrome --headless=new --remote-debugging-port=' + CDP_PORT + ' \\')
  console.error('  --user-data-dir=/tmp/inknote-chrome --password-store=basic about:blank')
  process.exit(2)
}

if (!pdf) console.log('note: no sample PDF found — skipping the pdf/stress suites (pass PDF=<file> to run them)')
console.log(`app: ${APP_URL}   chrome: 127.0.0.1:${CDP_PORT}   screenshots: ${OUT_DIR}\n`)

let failed = 0
let passed = 0
let skipped = 0
let suiteFailures = 0

for (const [name, note] of suites) {
  if (note) {
    skipped++
    console.log(`SKIP  ${name.padEnd(18)} ${note}`)
    continue
  }

  const { code, out } = await run(name)
  const summary = /summary: (\d+)\/(\d+) passed/.exec(out)
  const count = summary ? `${summary[1]}/${summary[2]}` : 'no summary'
  const total = summary ? Number(summary[2]) : 0
  const good = summary ? Number(summary[1]) : 0
  const suitePassed = code === 0 && summary && good === total

  passed += good
  failed += total - good

  if (!suitePassed) suiteFailures++

  console.log(`${suitePassed ? 'ok  ' : 'FAIL'}  ${name.padEnd(18)} ${count}`)

  if (!suitePassed) {
    if (!summary) {
      console.log(`        No test summary; exit code: ${code}`)
      console.log('        Last output from this suite:')
      console.log(out.trim().split('\n').slice(-40).map(line => '        ' + line).join('\n'))
    } else {
      for (const line of out.split('\n').filter(l => l.startsWith('FAIL'))) {
        console.log('        ' + line.trim())
      }
      if (code !== 0) console.log(`        Suite exit code: ${code}`)
    }
  }
}

console.log(`\n${passed} checks passed, ${failed} checks failed, ${suiteFailures} suite(s) failed${skipped ? `, ${skipped} suite(s) skipped` : ''}`)
process.exit(suiteFailures ? 1 : 0)
