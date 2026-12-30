import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'fs'
import { createHash } from 'crypto'
import { tmpdir } from 'os'
import { join } from 'path'
import { gzipSync } from 'zlib'
import AdmZip from 'adm-zip'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let testDir = ''

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  stopCore: vi.fn(),
  platform: process.platform as NodeJS.Platform
}))

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>()
  return { ...actual, platform: () => mocks.platform }
})
vi.mock('./chromeRequest', () => ({ get: mocks.get }))
vi.mock('../core/manager', () => ({ stopCore: mocks.stopCore }))
vi.mock('../config', () => ({ getAppConfig: () => Promise.resolve({ githubProxy: 'direct' }) }))
vi.mock('./dirs', () => ({
  specificCoreDir: () => join(testDir, 'data', 'cores'),
  mihomoCoreDir: () => join(testDir, 'bundle', 'sidecar')
}))
vi.mock('./logger', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() })
}))

const isWin = process.platform === 'win32'
const coreFile = `mihomo-specific${isWin ? '.exe' : ''}`

function archive(content: string): Buffer {
  if (!isWin) return gzipSync(Buffer.from(content))
  const zip = new AdmZip()
  zip.addFile(`mihomo-windows-amd64-compatible.exe`, Buffer.from(content))
  return zip.toBuffer()
}

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), 'mihomo-party-github-test-'))
  // the bundled sidecar is read-only for the user (root-owned app bundle on macOS/Linux)
  const bundle = join(testDir, 'bundle', 'sidecar')
  mkdirSync(bundle, { recursive: true })
  chmodSync(bundle, 0o555)
  vi.clearAllMocks()
})

afterEach(() => {
  mocks.platform = process.platform
  chmodSync(join(testDir, 'bundle', 'sidecar'), 0o755)
  rmSync(testDir, { recursive: true, force: true })
})

describe('installMihomoCore (#1269)', () => {
  it('installs into the user data directory even though the bundled sidecar is read-only', async () => {
    mocks.get.mockResolvedValue({ status: 200, data: archive('core v1.19.24') })
    const { installMihomoCore } = await import('./github')

    await installMihomoCore('v1.19.24')

    const coreDir = join(testDir, 'data', 'cores')
    expect(readFileSync(join(coreDir, coreFile), 'utf8')).toBe('core v1.19.24')
    // the downloaded archive is removed afterwards
    expect(readdirSync(coreDir)).toEqual([coreFile])
    expect(readdirSync(join(testDir, 'bundle', 'sidecar'))).toEqual([])
    expect(mocks.stopCore).not.toHaveBeenCalled()
  })

  it('stops the running core before replacing an installed one', async () => {
    mocks.get.mockResolvedValue({ status: 200, data: archive('core v1.19.24') })
    const { installMihomoCore } = await import('./github')
    await installMihomoCore('v1.19.24')

    mocks.get.mockResolvedValue({ status: 200, data: archive('core v1.19.25') })
    await installMihomoCore('v1.19.25')

    expect(mocks.stopCore).toHaveBeenCalledWith(true)
    expect(readFileSync(join(testDir, 'data', 'cores', coreFile), 'utf8')).toBe('core v1.19.25')
  })

  it('leaves no archive behind when the download fails', async () => {
    mocks.get.mockResolvedValue({ status: 404, statusText: 'Not Found', data: Buffer.alloc(0) })
    const { installMihomoCore } = await import('./github')

    await expect(installMihomoCore('v0.0.0')).rejects.toThrow('HTTP 404')
    expect(existsSync(join(testDir, 'data', 'cores', `temp-core.${isWin ? 'zip' : 'gz'}`))).toBe(
      false
    )
  })
})

describe('installLocalMihomoCore', () => {
  it('copies a local binary into specificCoreDir and returns its basename', async () => {
    const srcPath = join(testDir, isWin ? 'custom-mihomo.exe' : 'custom-mihomo')
    writeFileSync(srcPath, 'custom core v1')
    const { installLocalMihomoCore } = await import('./github')

    const fileName = await installLocalMihomoCore(srcPath)

    const targetPath = join(testDir, 'data', 'cores', coreFile)
    expect(fileName).toBe(isWin ? 'custom-mihomo.exe' : 'custom-mihomo')
    expect(readFileSync(targetPath, 'utf8')).toBe('custom core v1')
    expect(readdirSync(join(testDir, 'data', 'cores'))).toEqual([coreFile])
    if (!isWin) {
      expect(statSync(targetPath).mode & 0o111).not.toBe(0)
    }
    expect(mocks.stopCore).not.toHaveBeenCalled()
  })

  it('stops the core before replacing an existing specific core', async () => {
    const first = join(testDir, 'first-core')
    const second = join(testDir, 'second-core')
    writeFileSync(first, 'core v1')
    writeFileSync(second, 'core v2')
    const { installLocalMihomoCore } = await import('./github')

    await installLocalMihomoCore(first)
    await installLocalMihomoCore(second)

    expect(mocks.stopCore).toHaveBeenCalledWith(true)
    expect(readFileSync(join(testDir, 'data', 'cores', coreFile), 'utf8')).toBe('core v2')
    expect(readdirSync(join(testDir, 'data', 'cores'))).toEqual([coreFile])
  })

  it('handles selecting the already-installed specific core path without stopping or truncating', async () => {
    const coreDir = join(testDir, 'data', 'cores')
    mkdirSync(coreDir, { recursive: true })
    const targetPath = join(coreDir, coreFile)
    writeFileSync(targetPath, 'existing core')
    const { installLocalMihomoCore } = await import('./github')

    const fileName = await installLocalMihomoCore(targetPath)

    expect(fileName).toBe(coreFile)
    expect(readFileSync(targetPath, 'utf8')).toBe('existing core')
    expect(mocks.stopCore).not.toHaveBeenCalled()
  })

  it('rejects empty files and directories', async () => {
    const emptyPath = join(testDir, 'empty-core')
    const dirPath = join(testDir, 'core-dir')
    writeFileSync(emptyPath, '')
    mkdirSync(dirPath)
    const { installLocalMihomoCore } = await import('./github')

    await expect(installLocalMihomoCore('')).rejects.toThrow('empty')
    await expect(installLocalMihomoCore(emptyPath)).rejects.toThrow('empty')
    await expect(installLocalMihomoCore(dirPath)).rejects.toThrow('not a file')
    expect(mocks.stopCore).not.toHaveBeenCalled()
  })
})

describe('custom Txyh-21/mihomo updater', () => {
  const archDescriptor = Object.getOwnPropertyDescriptor(process, 'arch')

  afterEach(() => {
    if (archDescriptor) {
      Object.defineProperty(process, 'arch', archDescriptor)
    }
  })

  it('resolves latest release directly from SHA256SUMS.txt without calling GitHub API', async () => {
    const zipHash = 'b'.repeat(64)
    const exeHash = 'a'.repeat(64)
    mocks.get.mockResolvedValueOnce({
      status: 200,
      statusText: 'OK',
      data: `${exeHash}  mihomo-windows-amd64.exe\n${zipHash}  mihomo-windows-amd64-v1.19.36-6-txyh.zip\n`
    })

    const { getLatestCustomMihomoRelease } = await import('./github')
    const release = await getLatestCustomMihomoRelease()

    expect(mocks.get).toHaveBeenCalledTimes(1)
    expect(mocks.get).toHaveBeenCalledWith(
      'https://github.com/Txyh-21/mihomo/releases/latest/download/SHA256SUMS.txt',
      expect.anything()
    )
    expect(release).toEqual({
      tag: 'v1.19.36-6-txyh',
      name: 'v1.19.36-6-txyh',
      assetName: 'mihomo-windows-amd64-v1.19.36-6-txyh.zip',
      downloadUrl:
        'https://github.com/Txyh-21/mihomo/releases/download/v1.19.36-6-txyh/mihomo-windows-amd64-v1.19.36-6-txyh.zip',
      sha256Url:
        'https://github.com/Txyh-21/mihomo/releases/download/v1.19.36-6-txyh/SHA256SUMS.txt',
      sha256Digest: zipHash
    })
  })

  it('falls back to /releases/latest API and prefers the versioned zip archive when SHA256SUMS.txt fails', async () => {
    mocks.get
      .mockResolvedValueOnce({ status: 404, statusText: 'Not Found', data: '' })
      .mockResolvedValueOnce({
        status: 200,
        data: {
          tag_name: 'v1.19.36-r1',
          name: 'Mihomo v1.19.36-r1 (Windows amd64)',
          draft: false,
          prerelease: false,
          assets: [
            {
              name: 'mihomo-windows-amd64.exe',
              browser_download_url:
                'https://github.com/Txyh-21/mihomo/releases/download/v1.19.36-r1/mihomo-windows-amd64.exe'
            },
            {
              name: 'mihomo-windows-amd64-v1.19.36-r1.zip',
              browser_download_url:
                'https://github.com/Txyh-21/mihomo/releases/download/v1.19.36-r1/mihomo-windows-amd64-v1.19.36-r1.zip'
            },
            {
              name: 'SHA256SUMS.txt',
              browser_download_url:
                'https://github.com/Txyh-21/mihomo/releases/download/v1.19.36-r1/SHA256SUMS.txt'
            }
          ]
        }
      })

    const { getLatestCustomMihomoRelease } = await import('./github')
    const release = await getLatestCustomMihomoRelease()

    expect(mocks.get).toHaveBeenNthCalledWith(
      1,
      'https://github.com/Txyh-21/mihomo/releases/latest/download/SHA256SUMS.txt',
      expect.anything()
    )
    expect(mocks.get).toHaveBeenNthCalledWith(
      2,
      'https://api.github.com/repos/Txyh-21/mihomo/releases/latest',
      expect.anything()
    )
    expect(release).toEqual({
      tag: 'v1.19.36-r1',
      name: 'Mihomo v1.19.36-r1 (Windows amd64)',
      assetName: 'mihomo-windows-amd64-v1.19.36-r1.zip',
      downloadUrl:
        'https://github.com/Txyh-21/mihomo/releases/download/v1.19.36-r1/mihomo-windows-amd64-v1.19.36-r1.zip',
      sha256Url: 'https://github.com/Txyh-21/mihomo/releases/download/v1.19.36-r1/SHA256SUMS.txt',
      sha256Digest: undefined
    })
  })

  it('downloads zip archive, verifies SHA256SUMS.txt, extracts exe, stops core, and cleans up', async () => {
    mocks.platform = 'win32'
    Object.defineProperty(process, 'arch', { value: 'x64', configurable: true })

    const coreDir = join(testDir, 'data', 'cores')
    mkdirSync(coreDir, { recursive: true })
    writeFileSync(join(coreDir, 'mihomo-specific.exe'), 'old core')

    const zip = new AdmZip()
    zip.addFile('mihomo-windows-amd64.exe', Buffer.from('zipped custom mihomo exe'))
    const zipBuffer = zip.toBuffer()
    const zipHash = createHash('sha256').update(zipBuffer).digest('hex')
    const sums = `${'a'.repeat(64)}  mihomo-windows-amd64.exe\n${zipHash}  mihomo-windows-amd64-v1.19.36-r1.zip\n`

    mocks.get
      .mockResolvedValueOnce({ status: 404, statusText: 'Not Found', data: '' })
      .mockResolvedValueOnce({
        status: 200,
        data: {
          tag_name: 'v1.19.36-r1',
          draft: false,
          prerelease: false,
          assets: [
            {
              name: 'mihomo-windows-amd64.exe',
              browser_download_url: 'https://example.com/mihomo-windows-amd64.exe'
            },
            {
              name: 'mihomo-windows-amd64-v1.19.36-r1.zip',
              browser_download_url: 'https://example.com/mihomo-windows-amd64-v1.19.36-r1.zip'
            },
            {
              name: 'SHA256SUMS.txt',
              browser_download_url: 'https://example.com/SHA256SUMS.txt'
            }
          ]
        }
      })
      .mockResolvedValueOnce({ status: 200, data: zipBuffer })
      .mockResolvedValueOnce({ status: 200, data: Buffer.from(sums) })

    const { installLatestCustomMihomoCore } = await import('./github')
    const result = await installLatestCustomMihomoCore()

    expect(result).toEqual({ tag: 'v1.19.36-r1', updated: true })
    expect(mocks.stopCore).toHaveBeenCalledWith(true)
    expect(readFileSync(join(coreDir, 'mihomo-specific.exe'), 'utf8')).toBe(
      'zipped custom mihomo exe'
    )
    expect(readdirSync(coreDir)).toEqual(['mihomo-specific.exe'])
  })

  it('skips downloading when running version or specificVersion already matches latest tag', async () => {
    mocks.platform = 'win32'
    Object.defineProperty(process, 'arch', { value: 'x64', configurable: true })

    mocks.get.mockResolvedValue({
      status: 200,
      statusText: 'OK',
      data: `${'a'.repeat(64)}  mihomo-windows-amd64-v1.19.36-r1.zip\n`
    })

    const { installLatestCustomMihomoCore } = await import('./github')

    await expect(
      installLatestCustomMihomoCore({ core: 'mihomo', runningVersion: 'v1.19.36-r1-96365d75' })
    ).resolves.toEqual({ tag: 'v1.19.36-r1', updated: false })

    await expect(
      installLatestCustomMihomoCore({ core: 'mihomo-specific', specificVersion: 'v1.19.36-r1' })
    ).resolves.toEqual({ tag: 'v1.19.36-r1', updated: false })

    expect(mocks.get).toHaveBeenCalledTimes(2)
    expect(mocks.stopCore).not.toHaveBeenCalled()
  })

  it('does not treat v1.19.36-r10 as matching v1.19.36-r1', async () => {
    mocks.platform = 'win32'
    Object.defineProperty(process, 'arch', { value: 'x64', configurable: true })

    const zip = new AdmZip()
    zip.addFile('mihomo-windows-amd64.exe', Buffer.from('r1 exe'))
    const zipBuffer = zip.toBuffer()
    const zipHash = createHash('sha256').update(zipBuffer).digest('hex')

    mocks.get
      .mockResolvedValueOnce({
        status: 200,
        statusText: 'OK',
        data: `${zipHash}  mihomo-windows-amd64-v1.19.36-r1.zip\n`
      })
      .mockResolvedValueOnce({ status: 200, data: zipBuffer })

    const { installLatestCustomMihomoCore } = await import('./github')
    await expect(
      installLatestCustomMihomoCore({ core: 'mihomo', runningVersion: 'v1.19.36-r10-abcd1234' })
    ).resolves.toEqual({ tag: 'v1.19.36-r1', updated: true })
  })

  it('rejects prerelease, draft, or releases missing mihomo-windows-amd64.exe', async () => {
    const { getLatestCustomMihomoRelease } = await import('./github')

    mocks.get
      .mockResolvedValueOnce({ status: 404, statusText: 'Not Found', data: '' })
      .mockResolvedValueOnce({
        status: 200,
        data: {
          tag_name: 'v1.19.36-rc1',
          draft: false,
          prerelease: true,
          assets: [
            {
              name: 'mihomo-windows-amd64.exe',
              browser_download_url: 'https://example.com/rc.exe'
            }
          ]
        }
      })
    await expect(getLatestCustomMihomoRelease()).rejects.toThrow('Invalid latest release')

    mocks.get
      .mockResolvedValueOnce({ status: 404, statusText: 'Not Found', data: '' })
      .mockResolvedValueOnce({
        status: 200,
        data: {
          tag_name: 'v1.19.36-r1',
          draft: false,
          prerelease: false,
          assets: [{ name: 'mihomo-linux-amd64.gz', browser_download_url: 'https://example.com/a' }]
        }
      })
    await expect(getLatestCustomMihomoRelease()).rejects.toThrow('missing mihomo-windows-amd64.exe')
  })

  it('falls back to raw exe when no zip archive is present', async () => {
    mocks.platform = 'win32'
    Object.defineProperty(process, 'arch', { value: 'x64', configurable: true })

    const coreDir = join(testDir, 'data', 'cores')
    mkdirSync(coreDir, { recursive: true })
    writeFileSync(join(coreDir, 'mihomo-specific.exe'), 'old core')

    const payload = Buffer.from('new custom mihomo exe')
    const hash = createHash('sha256').update(payload).digest('hex')
    mocks.get
      .mockResolvedValueOnce({ status: 404, statusText: 'Not Found', data: '' })
      .mockResolvedValueOnce({
        status: 200,
        data: {
          tag_name: 'v1.19.36-r1',
          draft: false,
          prerelease: false,
          assets: [
            {
              name: 'mihomo-windows-amd64.exe',
              browser_download_url: 'https://example.com/mihomo-windows-amd64.exe'
            },
            {
              name: 'mihomo-windows-amd64.exe.sha256',
              browser_download_url: 'https://example.com/mihomo-windows-amd64.exe.sha256'
            }
          ]
        }
      })
      .mockResolvedValueOnce({ status: 200, data: payload })
      .mockResolvedValueOnce({
        status: 200,
        data: Buffer.from(`${hash}  mihomo-windows-amd64.exe\n`)
      })

    const { installLatestCustomMihomoCore } = await import('./github')
    const result = await installLatestCustomMihomoCore()

    expect(result).toEqual({ tag: 'v1.19.36-r1', updated: true })
    expect(mocks.stopCore).toHaveBeenCalledWith(true)
    expect(readFileSync(join(coreDir, 'mihomo-specific.exe'), 'utf8')).toBe('new custom mihomo exe')
    expect(readdirSync(coreDir)).toEqual(['mihomo-specific.exe'])
  })

  it('rejects mismatched SHA-256 without stopping or overwriting the existing core', async () => {
    mocks.platform = 'win32'
    Object.defineProperty(process, 'arch', { value: 'x64', configurable: true })

    const coreDir = join(testDir, 'data', 'cores')
    mkdirSync(coreDir, { recursive: true })
    writeFileSync(join(coreDir, 'mihomo-specific.exe'), 'existing good core')

    mocks.get
      .mockResolvedValueOnce({ status: 404, statusText: 'Not Found', data: '' })
      .mockResolvedValueOnce({
        status: 200,
        data: {
          tag_name: 'v1.19.36-r1',
          draft: false,
          prerelease: false,
          assets: [
            {
              name: 'mihomo-windows-amd64.exe',
              browser_download_url: 'https://example.com/mihomo-windows-amd64.exe',
              digest: `sha256:${'0'.repeat(64)}`
            }
          ]
        }
      })
      .mockResolvedValueOnce({ status: 200, data: Buffer.from('corrupted payload') })

    const { installLatestCustomMihomoCore } = await import('./github')
    await expect(installLatestCustomMihomoCore()).rejects.toThrow('SHA-256 mismatch')
    expect(mocks.stopCore).not.toHaveBeenCalled()
    expect(readFileSync(join(coreDir, 'mihomo-specific.exe'), 'utf8')).toBe('existing good core')
    expect(readdirSync(coreDir)).toEqual(['mihomo-specific.exe'])
  })

  it('rejects unsafe release tags before downloading', async () => {
    mocks.platform = 'win32'
    Object.defineProperty(process, 'arch', { value: 'x64', configurable: true })

    mocks.get
      .mockResolvedValueOnce({ status: 404, statusText: 'Not Found', data: '' })
      .mockResolvedValueOnce({
        status: 200,
        data: {
          tag_name: '../evil',
          draft: false,
          prerelease: false,
          assets: [
            {
              name: 'mihomo-windows-amd64.exe',
              browser_download_url: 'https://example.com/evil.exe'
            }
          ]
        }
      })

    const { installLatestCustomMihomoCore } = await import('./github')
    await expect(installLatestCustomMihomoCore()).rejects.toThrow('Invalid release tag')
    expect(mocks.get).toHaveBeenCalledTimes(2)
    expect(mocks.stopCore).not.toHaveBeenCalled()
  })
})
