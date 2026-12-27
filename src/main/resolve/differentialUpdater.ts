import { createHash } from 'crypto'
import { open, stat } from 'fs/promises'
import { gunzipSync } from 'zlib'

export interface BlockMapFile {
  name: string
  offset: number
  checksums: string[]
  sizes: number[]
}

export interface BlockMap {
  version: '1' | '2'
  files: BlockMapFile[]
}

export type DiffOperation =
  | { kind: 'copy'; oldOffset: number; newOffset: number; size: number }
  | { kind: 'download'; start: number; end: number }

export interface DiffPlan {
  operations: DiffOperation[]
  totalSize: number
  downloadBytes: number
  savedBytes: number
  rangeCount: number
}

const DEFAULT_MAX_GAP_BYTES = 16 * 1024
const DEFAULT_MAX_RANGE_BYTES = 8 * 1024 * 1024
const COPY_SLICE_BYTES = 1024 * 1024
const MAX_RANGE_REQUESTS = 1000
const MAX_DOWNLOAD_RATIO = 0.9

export function getBlockMapFileSize(blockMap: BlockMap): number {
  const file = blockMap.files[0]
  return file.offset + file.sizes.reduce((sum, size) => sum + size, 0)
}

export function parseBlockMap(buffer: Buffer): BlockMap {
  const raw = JSON.parse(gunzipSync(buffer).toString('utf8')) as Partial<BlockMap>
  if ((raw.version !== '1' && raw.version !== '2') || !Array.isArray(raw.files) || !raw.files[0]) {
    throw new Error('Invalid blockmap structure')
  }
  const file = raw.files[0]
  if (
    typeof file.name !== 'string' ||
    typeof file.offset !== 'number' ||
    !Number.isInteger(file.offset) ||
    file.offset < 0 ||
    !Array.isArray(file.checksums) ||
    !Array.isArray(file.sizes) ||
    file.checksums.length !== file.sizes.length ||
    file.sizes.some((size) => typeof size !== 'number' || !Number.isInteger(size) || size <= 0) ||
    file.checksums.some((checksum) => typeof checksum !== 'string' || !checksum)
  ) {
    throw new Error('Invalid blockmap file entry')
  }
  return raw as BlockMap
}

function appendDownloadOp(
  ops: DiffOperation[],
  start: number,
  end: number,
  maxGapBytes: number,
  maxRangeBytes: number
): void {
  const last = ops[ops.length - 1]
  if (last && last.kind === 'download') {
    const gap = start - last.end - 1
    const mergedLen = end - last.start + 1
    if (gap <= maxGapBytes && mergedLen <= maxRangeBytes) {
      last.end = end
      return
    }
  }
  // If we bridged over trailing copy ops whose total size <= maxGapBytes, merge across them.
  let scan = ops.length - 1
  let gapBytes = 0
  while (scan >= 0 && ops[scan].kind === 'copy') {
    gapBytes += (ops[scan] as { kind: 'copy'; size: number }).size
    if (gapBytes > maxGapBytes) break
    scan--
  }
  if (scan >= 0 && scan < ops.length - 1 && gapBytes <= maxGapBytes) {
    const prevDownload = ops[scan]
    if (prevDownload.kind === 'download' && end - prevDownload.start + 1 <= maxRangeBytes) {
      prevDownload.end = end
      ops.length = scan + 1
      return
    }
  }
  ops.push({ kind: 'download', start, end })
}

export function buildDiffPlan(
  oldMap: BlockMap,
  newMap: BlockMap,
  maxGapBytes = DEFAULT_MAX_GAP_BYTES,
  maxRangeBytes = DEFAULT_MAX_RANGE_BYTES
): DiffPlan {
  const oldFile = oldMap.files[0]
  const newFile = newMap.files[0]

  const oldIndex = new Map<string, number>()
  let oldOffset = oldFile.offset
  for (let i = 0; i < oldFile.checksums.length; i++) {
    const size = oldFile.sizes[i]
    const key = `${oldFile.checksums[i]}:${size}`
    if (!oldIndex.has(key)) {
      oldIndex.set(key, oldOffset)
    }
    oldOffset += size
  }

  const operations: DiffOperation[] = []
  if (newFile.offset > 0) {
    let pos = 0
    while (pos < newFile.offset) {
      const end = Math.min(newFile.offset - 1, pos + maxRangeBytes - 1)
      operations.push({ kind: 'download', start: pos, end })
      pos = end + 1
    }
  }

  let newOffset = newFile.offset
  for (let i = 0; i < newFile.checksums.length; i++) {
    const size = newFile.sizes[i]
    const key = `${newFile.checksums[i]}:${size}`
    const matchedOldOffset = oldIndex.get(key)
    if (matchedOldOffset !== undefined) {
      operations.push({ kind: 'copy', oldOffset: matchedOldOffset, newOffset, size })
    } else {
      let remaining = size
      let pos = newOffset
      while (remaining > 0) {
        const chunkLen = Math.min(remaining, maxRangeBytes)
        appendDownloadOp(operations, pos, pos + chunkLen - 1, maxGapBytes, maxRangeBytes)
        pos += chunkLen
        remaining -= chunkLen
      }
    }
    newOffset += size
  }

  const totalSize = newOffset
  let downloadBytes = 0
  let rangeCount = 0
  for (const op of operations) {
    if (op.kind === 'download') {
      downloadBytes += op.end - op.start + 1
      rangeCount++
    }
  }

  return {
    operations,
    totalSize,
    downloadBytes,
    savedBytes: Math.max(0, totalSize - downloadBytes),
    rangeCount
  }
}

export function shouldUseDifferential(plan: DiffPlan): boolean {
  if (plan.totalSize <= 0) return false
  if (plan.rangeCount > MAX_RANGE_REQUESTS) return false
  return plan.downloadBytes < plan.totalSize * MAX_DOWNLOAD_RATIO
}

export interface DifferentialDownloadOptions {
  oldInstallerPath: string
  oldBlockMapBuffer: Buffer
  newBlockMapBuffer: Buffer
  outputPath: string
  expectedSha256: string
  downloadRange: (start: number, end: number) => Promise<Buffer>
  onProgress?: (loaded: number, total: number) => void
}

export async function downloadWithBlockMap(
  options: DifferentialDownloadOptions
): Promise<{ downloadBytes: number; totalSize: number }> {
  const {
    oldInstallerPath,
    oldBlockMapBuffer,
    newBlockMapBuffer,
    outputPath,
    expectedSha256,
    downloadRange,
    onProgress
  } = options

  const oldMap = parseBlockMap(oldBlockMapBuffer)
  const newMap = parseBlockMap(newBlockMapBuffer)
  if (oldMap.version !== newMap.version) {
    throw new Error(`Blockmap version mismatch: ${oldMap.version} vs ${newMap.version}`)
  }

  const expectedOldSize = getBlockMapFileSize(oldMap)
  const actualOldSize = (await stat(oldInstallerPath)).size
  if (actualOldSize !== expectedOldSize) {
    throw new Error(
      `Base installer size mismatch: expected ${expectedOldSize}, got ${actualOldSize}`
    )
  }

  const plan = buildDiffPlan(oldMap, newMap)
  if (!shouldUseDifferential(plan)) {
    throw new Error(
      `Differential update not beneficial (${plan.downloadBytes}/${plan.totalSize} bytes, ${plan.rangeCount} ranges)`
    )
  }

  const hash = createHash('sha256')
  const oldFd = await open(oldInstallerPath, 'r')
  const outFd = await open(outputPath, 'w')
  let downloadedSoFar = 0
  const copyBuf = Buffer.allocUnsafe(COPY_SLICE_BYTES)

  try {
    for (const op of plan.operations) {
      if (op.kind === 'copy') {
        let remaining = op.size
        let readPos = op.oldOffset
        while (remaining > 0) {
          const toRead = Math.min(remaining, COPY_SLICE_BYTES)
          const { bytesRead } = await oldFd.read(copyBuf, 0, toRead, readPos)
          if (bytesRead !== toRead) {
            throw new Error(`Short read from base installer at offset ${readPos}`)
          }
          const slice = copyBuf.subarray(0, bytesRead)
          hash.update(slice)
          await outFd.write(slice)
          readPos += bytesRead
          remaining -= bytesRead
        }
      } else {
        const expectedLen = op.end - op.start + 1
        const chunk = await downloadRange(op.start, op.end)
        if (chunk.length !== expectedLen) {
          throw new Error(
            `Range length mismatch for ${op.start}-${op.end}: expected ${expectedLen}, got ${chunk.length}`
          )
        }
        hash.update(chunk)
        await outFd.write(chunk)
        downloadedSoFar += expectedLen
        if (onProgress && plan.downloadBytes > 0) {
          onProgress(downloadedSoFar, plan.downloadBytes)
        }
      }
    }
  } finally {
    await Promise.allSettled([oldFd.close(), outFd.close()])
  }

  const actualSha256 = hash.digest('hex')
  if (actualSha256.toLowerCase() !== expectedSha256.toLowerCase()) {
    throw new Error(
      `Differential integrity check failed: expected ${expectedSha256}, got ${actualSha256}`
    )
  }

  return { downloadBytes: plan.downloadBytes, totalSize: plan.totalSize }
}
