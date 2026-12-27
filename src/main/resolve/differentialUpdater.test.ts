import { createHash } from 'crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { gzipSync } from 'zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type BlockMap,
  buildDiffPlan,
  downloadWithBlockMap,
  parseBlockMap,
  shouldUseDifferential
} from './differentialUpdater'

function makeBlockMap(chunks: Buffer[], offset = 0): Buffer {
  const blockMap: BlockMap = {
    version: '2',
    files: [
      {
        name: 'file',
        offset,
        checksums: chunks.map((chunk) =>
          createHash('sha256').update(chunk).digest('base64').slice(0, 24)
        ),
        sizes: chunks.map((chunk) => chunk.length)
      }
    ]
  }
  return gzipSync(Buffer.from(JSON.stringify(blockMap)))
}

let tempDir = ''

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'clash-party-diff-test-'))
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

describe('differentialUpdater', () => {
  it('parses valid v2 blockmaps and rejects malformed data', () => {
    const valid = makeBlockMap([Buffer.from('hello'), Buffer.from('world')])
    const parsed = parseBlockMap(valid)
    expect(parsed.version).toBe('2')
    expect(parsed.files[0].sizes).toEqual([5, 5])

    const invalid = gzipSync(Buffer.from(JSON.stringify({ version: '9', files: [] })))
    expect(() => parseBlockMap(invalid)).toThrow('Invalid blockmap')
  })

  it('reuses unchanged chunks, merges adjacent download ranges, and bridges tiny gaps', () => {
    const sameBig = Buffer.alloc(64 * 1024, 'A')
    const sameTiny = Buffer.alloc(4 * 1024, 'B')
    const old1 = Buffer.alloc(16 * 1024, 'C')
    const old2 = Buffer.alloc(16 * 1024, 'D')
    const new1 = Buffer.alloc(16 * 1024, 'X')
    const new2 = Buffer.alloc(16 * 1024, 'Y')

    const oldMap = parseBlockMap(makeBlockMap([sameBig, old1, sameTiny, old2]))
    const newMap = parseBlockMap(makeBlockMap([sameBig, new1, sameTiny, new2]))

    const plan = buildDiffPlan(oldMap, newMap, 16 * 1024)
    expect(plan.operations).toEqual([
      { kind: 'copy', oldOffset: 0, newOffset: 0, size: sameBig.length },
      {
        kind: 'download',
        start: sameBig.length,
        end: sameBig.length + new1.length + sameTiny.length + new2.length - 1
      }
    ])
    expect(plan.rangeCount).toBe(1)
    expect(shouldUseDifferential(plan)).toBe(true)
  })

  it('declines differential download when nearly every byte changed', () => {
    const oldMap = parseBlockMap(makeBlockMap([Buffer.alloc(32 * 1024, 'A')]))
    const newMap = parseBlockMap(makeBlockMap([Buffer.alloc(32 * 1024, 'B')]))
    const plan = buildDiffPlan(oldMap, newMap)
    expect(shouldUseDifferential(plan)).toBe(false)
  })

  it('assembles the new installer from local blocks + range downloads and verifies SHA-256', async () => {
    const keep1 = Buffer.alloc(64 * 1024, 1)
    const changed = Buffer.alloc(8 * 1024, 2)
    const keep2 = Buffer.alloc(64 * 1024, 3)
    const replacement = Buffer.alloc(12 * 1024, 9)

    const oldBuf = Buffer.concat([keep1, changed, keep2])
    const newBuf = Buffer.concat([keep1, replacement, keep2])
    const oldPath = join(tempDir, 'old.exe')
    const outPath = join(tempDir, 'new.exe')
    writeFileSync(oldPath, oldBuf)

    const oldBlockMap = makeBlockMap([keep1, changed, keep2])
    const newBlockMap = makeBlockMap([keep1, replacement, keep2])
    const expectedSha256 = createHash('sha256').update(newBuf).digest('hex')
    const downloadRange = vi.fn(async (start: number, end: number) =>
      newBuf.subarray(start, end + 1)
    )
    const onProgress = vi.fn()

    const result = await downloadWithBlockMap({
      oldInstallerPath: oldPath,
      oldBlockMapBuffer: oldBlockMap,
      newBlockMapBuffer: newBlockMap,
      outputPath: outPath,
      expectedSha256,
      downloadRange,
      onProgress
    })

    expect(downloadRange).toHaveBeenCalledTimes(1)
    expect(downloadRange).toHaveBeenCalledWith(keep1.length, keep1.length + replacement.length - 1)
    expect(result.downloadBytes).toBe(replacement.length)
    expect(result.totalSize).toBe(newBuf.length)
    expect(onProgress).toHaveBeenCalledWith(replacement.length, replacement.length)
    expect(readFileSync(outPath).equals(newBuf)).toBe(true)
  })

  it('throws on SHA-256 mismatch or base installer size mismatch', async () => {
    const keep = Buffer.alloc(64 * 1024, 1)
    const oldChanged = Buffer.alloc(8 * 1024, 2)
    const newChanged = Buffer.alloc(8 * 1024, 3)

    const oldPath = join(tempDir, 'old.exe')
    const outPath = join(tempDir, 'new.exe')
    writeFileSync(oldPath, Buffer.concat([keep, oldChanged]))

    const oldBlockMap = makeBlockMap([keep, oldChanged])
    const newBlockMap = makeBlockMap([keep, newChanged])

    await expect(
      downloadWithBlockMap({
        oldInstallerPath: oldPath,
        oldBlockMapBuffer: oldBlockMap,
        newBlockMapBuffer: newBlockMap,
        outputPath: outPath,
        expectedSha256: '0'.repeat(64),
        downloadRange: async () => newChanged
      })
    ).rejects.toThrow('integrity check failed')

    writeFileSync(oldPath, Buffer.from('truncated'))
    await expect(
      downloadWithBlockMap({
        oldInstallerPath: oldPath,
        oldBlockMapBuffer: oldBlockMap,
        newBlockMapBuffer: newBlockMap,
        outputPath: outPath,
        expectedSha256: '0'.repeat(64),
        downloadRange: async () => newChanged
      })
    ).rejects.toThrow('Base installer size mismatch')
  })
})
