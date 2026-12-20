import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, copyFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const test = fileURLToPath(new URL('.', import.meta.url))
const work = mkdtempSync(join(tmpdir(), 'unishare-edge-'))
try {
  mkdirSync(join(work, 'dist', 'state'), { recursive: true })
  copyFileSync(join(test, 'edge.capnp'), join(work, 'edge.capnp'))
  execFileSync(
    'esbuild',
    [
      join(test, 'edge.ts'),
      '--bundle',
      // This scenario has no storage credentials. Signing is covered by provider tests.
      '--external:aws4fetch',
      '--format=esm',
      '--platform=browser',
      '--outfile=' + join(work, 'dist', 'test.mjs'),
    ],
    { stdio: 'inherit' },
  )
  execFileSync('workerd', ['test', 'edge.capnp'], { cwd: work, stdio: 'inherit' })
} finally {
  rmSync(work, { recursive: true, force: true })
}
