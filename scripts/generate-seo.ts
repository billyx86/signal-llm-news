import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { stories } from '@/data/news'
import { buildRobotsTxt, buildSitemapXml } from '@/lib/seo'

type SeoAsset = {
  readonly relativePath: string
  readonly fullPath: string
  readonly expected: string
}

type DiffResult =
  | { readonly status: 'match' }
  | { readonly status: 'missing' }
  | {
      readonly status: 'changed'
      readonly line: number
      readonly expectedLine: string | undefined
      readonly actualLine: string | undefined
    }

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = path.resolve(__dirname, '..')
const PUBLIC_DIR = path.join(ROOT_DIR, 'public')

function buildAssets(): readonly SeoAsset[] {
  return [
    {
      relativePath: 'public/robots.txt',
      fullPath: path.join(PUBLIC_DIR, 'robots.txt'),
      expected: buildRobotsTxt(),
    },
    {
      relativePath: 'public/sitemap.xml',
      fullPath: path.join(PUBLIC_DIR, 'sitemap.xml'),
      expected: buildSitemapXml(stories),
    },
  ]
}

function diffContent(expected: string, actual: string | null): DiffResult {
  if (actual === null) {
    return { status: 'missing' }
  }
  if (actual === expected) {
    return { status: 'match' }
  }

  const expectedLines = expected.split('\n')
  const actualLines = actual.split('\n')
  const maxLines = Math.max(expectedLines.length, actualLines.length)

  for (let i = 0; i < maxLines; i += 1) {
    if (expectedLines[i] !== actualLines[i]) {
      return {
        status: 'changed',
        line: i + 1,
        expectedLine: expectedLines[i],
        actualLine: actualLines[i],
      }
    }
  }

  return {
    status: 'changed',
    line: 1,
    expectedLine: expectedLines[0],
    actualLine: actualLines[0],
  }
}

function formatLine(value: string | undefined): string {
  return value === undefined ? '<EOF>' : JSON.stringify(value)
}

function readExisting(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8')
  } catch (error: unknown) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    ) {
      return null
    }
    throw error
  }
}

function printUsage(): void {
  console.log('Usage: generate-seo [--check]')
  console.log('  (default)  Regenerate public/robots.txt and public/sitemap.xml')
  console.log('  --check    Verify committed files match fresh builds (exits 1 on drift)')
}

function runCheck(assets: readonly SeoAsset[]): number {
  const drifted: string[] = []

  for (const asset of assets) {
    const actual = readExisting(asset.fullPath)
    const diff = diffContent(asset.expected, actual)

    if (diff.status === 'match') {
      continue
    }

    drifted.push(asset.relativePath)

    if (diff.status === 'missing') {
      console.error(`SEO drift detected: ${asset.relativePath} is missing`)
    } else {
      console.error(
        `SEO drift detected: ${asset.relativePath} differs at line ${diff.line}`,
      )
      console.error(`  expected: ${formatLine(diff.expectedLine)}`)
      console.error(`  actual:   ${formatLine(diff.actualLine)}`)
    }
  }

  if (drifted.length > 0) {
    console.error(
      `Drifted SEO asset(s): ${drifted.join(', ')}. Run \`npm run generate:seo\` and commit the updated files.`,
    )
    return 1
  }

  console.log(
    `SEO assets are up to date (${assets.map((a) => a.relativePath).join(', ')}).`,
  )
  return 0
}

function runWrite(assets: readonly SeoAsset[]): number {
  fs.mkdirSync(PUBLIC_DIR, { recursive: true })

  for (const asset of assets) {
    const existing = readExisting(asset.fullPath)
    fs.writeFileSync(asset.fullPath, asset.expected, 'utf8')
    const status = existing === asset.expected ? 'unchanged' : 'updated'
    console.log(`Wrote ${asset.relativePath} (${status})`)
  }

  return 0
}

function main(argv: readonly string[]): number {
  let checkMode = false

  for (const arg of argv) {
    if (arg === '--check') {
      checkMode = true
    } else if (arg === '--help' || arg === '-h') {
      printUsage()
      return 0
    } else {
      console.error(`Unknown argument: ${arg}`)
      printUsage()
      return 1
    }
  }

  const assets = buildAssets()
  return checkMode ? runCheck(assets) : runWrite(assets)
}

process.exitCode = main(process.argv.slice(2))
