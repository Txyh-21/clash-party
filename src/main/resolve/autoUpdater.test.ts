import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  spawn: vi.fn(),
  unref: vi.fn(),
  openPath: vi.fn(),
  quit: vi.fn(),
  checkAdminPrivileges: vi.fn(),
  getAppConfig: vi.fn(),
  getControledMihomoConfig: vi.fn(),
  existsSync: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  get: vi.fn(),
  getVersion: vi.fn(() => '2.0.0')
}))

vi.mock('electron', () => ({
  app: { getVersion: h.getVersion, quit: h.quit },
  shell: { openPath: h.openPath }
}))
vi.mock('child_process', () => ({ spawn: h.spawn, exec: vi.fn(), execSync: vi.fn() }))
vi.mock('fs', () => ({ existsSync: h.existsSync }))
vi.mock('fs/promises', () => ({
  copyFile: vi.fn(),
  readdir: vi.fn(async () => []),
  readFile: vi.fn(),
  rename: vi.fn(async () => {}),
  rm: vi.fn(async () => {}),
  writeFile: vi.fn()
}))
vi.mock('os', () => ({ default: { release: () => '10.0.22631' } }))
vi.mock('i18next', () => ({ default: { t: (key: string) => key } }))
vi.mock('../window', () => ({ mainWindow: null }))
vi.mock('../utils/logger', () => ({
  appLogger: { info: h.info, warn: h.warn, error: h.error }
}))
vi.mock('../utils/dirs', () => ({
  dataDir: () => '/updates',
  exeDir: () => '/app',
  exePath: () => '/app/app.exe',
  isPortable: () => false,
  resourcesFilesDir: () => '/resources'
}))
vi.mock('../config', () => ({
  getAppConfig: h.getAppConfig,
  getControledMihomoConfig: h.getControledMihomoConfig
}))
vi.mock('../core/manager', () => ({ checkAdminPrivileges: h.checkAdminPrivileges }))
vi.mock('../utils/chromeRequest', () => ({ get: h.get }))

let autoUpdater: typeof import('./autoUpdater')
const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
}

function installerPath(version: string): string {
  return path.join('/updates', `clash-party-windows-${version}-${process.arch}-setup.exe`)
}

beforeEach(async () => {
  vi.resetModules()
  vi.resetAllMocks()
  setPlatform('win32')
  h.existsSync.mockReturnValue(true)
  h.getAppConfig.mockResolvedValue({})
  h.getControledMihomoConfig.mockResolvedValue({ 'mixed-port': 7890 })
  h.checkAdminPrivileges.mockResolvedValue(true)
  h.spawn.mockReturnValue({ unref: h.unref })
  h.unref.mockReturnValue(undefined)
  h.openPath.mockResolvedValue('')
  h.quit.mockReturnValue(undefined)
  h.info.mockResolvedValue(undefined)
  h.warn.mockResolvedValue(undefined)
  h.error.mockResolvedValue(undefined)
  h.getVersion.mockReturnValue('2.0.0')
  autoUpdater = await import('./autoUpdater')
})

afterEach(() => {
  if (platformDescriptor) {
    Object.defineProperty(process, 'platform', platformDescriptor)
  }
})

describe('downloadAndInstallUpdate on Windows', () => {
  it('spawns the installer detached as admin and quits the app', async () => {
    await autoUpdater.downloadAndInstallUpdate('1.2.3')

    expect(h.spawn).toHaveBeenCalledWith(
      installerPath('1.2.3'),
      ['/S', '--updated', '--force-run'],
      {
        detached: true,
        stdio: 'ignore'
      }
    )
    expect(h.unref).toHaveBeenCalledTimes(1)
    expect(h.quit).toHaveBeenCalledTimes(1)
    expect(h.openPath).not.toHaveBeenCalled()
  })

  it('throws when spawn fails and the shell.openPath fallback returns an error', async () => {
    h.spawn.mockImplementation(() => {
      throw new Error('spawn failed')
    })
    h.openPath.mockResolvedValue('Access is denied')

    await expect(autoUpdater.downloadAndInstallUpdate('1.2.3')).rejects.toThrow(
      'Failed to execute installer: spawn failed. Fallback also failed: Access is denied'
    )
    expect(h.openPath).toHaveBeenCalledWith(installerPath('1.2.3'))
    expect(h.quit).not.toHaveBeenCalled()
    expect(h.info).not.toHaveBeenCalledWith('Opened installer with shell.openPath as fallback')
  })

  it('uses a tag-prefixed local filename so same-version builds do not reuse stale installers', async () => {
    const tag = 'win-x64-20261223-0830Z-def5678'
    await autoUpdater.downloadAndInstallUpdate('2.0.0-txyh', tag)

    expect(h.spawn).toHaveBeenCalledWith(
      path.join('/updates', `${tag}-clash-party-windows-2.0.0-txyh-${process.arch}-setup.exe`),
      ['/S', '--updated', '--force-run'],
      {
        detached: true,
        stdio: 'ignore'
      }
    )
  })

  it('downloads installer and checksum from Txyh-21/clash-party using the release tag', async () => {
    const crypto = await import('crypto')
    const payload = Buffer.from('installer-bytes')
    const digest = crypto.createHash('sha256').update(payload).digest('hex')
    const tag = 'win-x64-20261223-0830Z-def5678'
    const file = `clash-party-windows-2.0.0-txyh-${process.arch}-setup.exe`

    h.existsSync.mockReturnValue(false)
    h.getAppConfig.mockResolvedValue({ githubProxy: 'direct' })
    h.get
      .mockResolvedValueOnce({
        status: 200,
        data: `${digest}  ${file}\n`
      })
      .mockResolvedValueOnce({
        status: 200,
        data: payload
      })

    await autoUpdater.downloadAndInstallUpdate('2.0.0-txyh', tag)

    expect(h.get).toHaveBeenNthCalledWith(
      1,
      `https://github.com/Txyh-21/clash-party/releases/download/${tag}/${file}.sha256`,
      expect.anything()
    )
    expect(h.get).toHaveBeenNthCalledWith(
      2,
      `https://github.com/Txyh-21/clash-party/releases/download/${tag}/${file}`,
      expect.anything()
    )
  })

  it('falls back to GitHub API digest when release .sha256 file is invalid or missing', async () => {
    const crypto = await import('crypto')
    const payload = Buffer.from('installer-payload-fallback')
    const digest = crypto.createHash('sha256').update(payload).digest('hex')
    const tag = 'v2.0.0-2-txyh'
    const file = `clash-party-windows-2.0.0-txyh-${process.arch}-setup.exe`

    h.existsSync.mockReturnValue(false)
    h.getAppConfig.mockResolvedValue({ githubProxy: 'direct' })
    h.get
      .mockResolvedValueOnce({
        status: 200,
        data: '<html>not a checksum</html>'
      })
      .mockResolvedValueOnce({
        status: 200,
        data: { assets: [{ name: file, digest: `sha256:${digest}` }] }
      })
      .mockResolvedValueOnce({
        status: 200,
        data: payload
      })

    await autoUpdater.downloadAndInstallUpdate('2.0.0-txyh', tag)

    expect(h.get).toHaveBeenNthCalledWith(
      1,
      `https://github.com/Txyh-21/clash-party/releases/download/${tag}/${file}.sha256`,
      expect.anything()
    )
    expect(h.get).toHaveBeenNthCalledWith(
      2,
      `https://api.github.com/repos/Txyh-21/clash-party/releases/tags/${tag}`,
      expect.anything()
    )
    expect(h.get).toHaveBeenNthCalledWith(
      3,
      `https://github.com/Txyh-21/clash-party/releases/download/${tag}/${file}`,
      expect.anything()
    )
  })

  it('rejects unsafe release tags before downloading', async () => {
    await expect(autoUpdater.downloadAndInstallUpdate('2.0.0-txyh', '../evil')).rejects.toThrow(
      'Invalid release tag'
    )
    expect(h.get).not.toHaveBeenCalled()
    expect(h.spawn).not.toHaveBeenCalled()
  })
})

describe('checkUpdate against Txyh-21/clash-party', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('fetches latest.yml from Txyh-21/clash-party and detects a newer base version', async () => {
    h.getAppConfig.mockResolvedValue({ githubProxy: 'direct' })
    h.get.mockResolvedValue({
      status: 200,
      data: 'version: 2.0.1-txyh\ntag: win-x64-20261223-0830Z-def5678\nchangelog: test\n'
    })

    const result = await autoUpdater.checkUpdate()

    expect(h.get).toHaveBeenCalledWith(
      'https://github.com/Txyh-21/clash-party/releases/latest/download/latest.yml',
      expect.anything()
    )
    expect(result).toEqual({
      version: '2.0.1-txyh',
      tag: 'win-x64-20261223-0830Z-def5678',
      changelog: 'test'
    })
  })

  it('detects a newer timestamped build tag when base version matches', async () => {
    vi.stubGlobal('__BUILD_TAG__', 'win-x64-20261223-0725Z-abc1234')
    h.getAppConfig.mockResolvedValue({ githubProxy: 'direct' })
    h.get.mockResolvedValue({
      status: 200,
      data: 'version: 2.0.0-txyh\ntag: win-x64-20261223-0830Z-def5678\nchangelog: newer\n'
    })

    await expect(autoUpdater.checkUpdate()).resolves.toEqual({
      version: '2.0.0-txyh',
      tag: 'win-x64-20261223-0830Z-def5678',
      changelog: 'newer'
    })
  })

  it('detects a different sha within the same minute when base version matches', async () => {
    vi.stubGlobal('__BUILD_TAG__', 'win-x64-20261223-0725Z-abc1234')
    h.getAppConfig.mockResolvedValue({ githubProxy: 'direct' })
    h.get.mockResolvedValue({
      status: 200,
      data: 'version: 2.0.0-txyh\ntag: win-x64-20261223-0725Z-def5678\nchangelog: same-min\n'
    })

    await expect(autoUpdater.checkUpdate()).resolves.toMatchObject({
      tag: 'win-x64-20261223-0725Z-def5678'
    })
  })

  it('returns undefined for identical or older build tags on the same base version', async () => {
    vi.stubGlobal('__BUILD_TAG__', 'win-x64-20261223-0830Z-def5678')
    h.getAppConfig.mockResolvedValue({ githubProxy: 'direct' })
    h.get.mockResolvedValueOnce({
      status: 200,
      data: 'version: 2.0.0-txyh\ntag: win-x64-20261223-0830Z-def5678\nchangelog: same\n'
    })
    await expect(autoUpdater.checkUpdate()).resolves.toBeUndefined()

    h.get.mockResolvedValueOnce({
      status: 200,
      data: 'version: 2.0.0-txyh\ntag: win-x64-20261223-0725Z-abc1234\nchangelog: older\n'
    })
    await expect(autoUpdater.checkUpdate()).resolves.toBeUndefined()
  })

  it('returns undefined for the same base version when __BUILD_TAG__ is empty', async () => {
    vi.stubGlobal('__BUILD_TAG__', '')
    h.getAppConfig.mockResolvedValue({ githubProxy: 'direct' })
    h.get.mockResolvedValue({
      status: 200,
      data: 'version: 2.0.0-txyh\ntag: win-x64-20261223-0830Z-def5678\nchangelog: dev\n'
    })

    await expect(autoUpdater.checkUpdate()).resolves.toBeUndefined()
  })

  it('detects newer -<k>-txyh revisions on the same upstream base version', async () => {
    h.getVersion.mockReturnValue('2.0.6-1-txyh')
    vi.stubGlobal('__BUILD_TAG__', 'v2.0.6-1-txyh')
    h.getAppConfig.mockResolvedValue({ githubProxy: 'direct' })
    h.get.mockResolvedValueOnce({
      status: 200,
      data: 'version: 2.0.6-2-txyh\ntag: v2.0.6-2-txyh\nchangelog: rev2\n'
    })

    await expect(autoUpdater.checkUpdate()).resolves.toEqual({
      version: '2.0.6-2-txyh',
      tag: 'v2.0.6-2-txyh',
      changelog: 'rev2'
    })

    h.getVersion.mockReturnValue('2.0.6-2-txyh')
    vi.stubGlobal('__BUILD_TAG__', 'v2.0.6-2-txyh')
    h.get.mockResolvedValueOnce({
      status: 200,
      data: 'version: 2.0.6-10-txyh\ntag: v2.0.6-10-txyh\nchangelog: rev10\n'
    })

    await expect(autoUpdater.checkUpdate()).resolves.toEqual({
      version: '2.0.6-10-txyh',
      tag: 'v2.0.6-10-txyh',
      changelog: 'rev10'
    })
  })

  it('does not downgrade from -<k>-txyh to an older revision and upgrades on base bump', async () => {
    h.getVersion.mockReturnValue('2.0.6-3-txyh')
    vi.stubGlobal('__BUILD_TAG__', 'v2.0.6-3-txyh')
    h.getAppConfig.mockResolvedValue({ githubProxy: 'direct' })
    h.get.mockResolvedValueOnce({
      status: 200,
      data: 'version: 2.0.6-1-txyh\ntag: v2.0.6-1-txyh\nchangelog: older\n'
    })
    await expect(autoUpdater.checkUpdate()).resolves.toBeUndefined()

    h.get.mockResolvedValueOnce({
      status: 200,
      data: 'version: 2.0.6-2-txyh\ntag: v2.0.6-2-txyh\nchangelog: older2\n'
    })
    await expect(autoUpdater.checkUpdate()).resolves.toBeUndefined()

    h.get.mockResolvedValueOnce({
      status: 200,
      data: 'version: 2.0.7-1-txyh\ntag: v2.0.7-1-txyh\nchangelog: next-base\n'
    })
    await expect(autoUpdater.checkUpdate()).resolves.toEqual({
      version: '2.0.7-1-txyh',
      tag: 'v2.0.7-1-txyh',
      changelog: 'next-base'
    })
  })

  it('allows legacy win-x64 timestamped builds to upgrade to v<base>-1-txyh', async () => {
    h.getVersion.mockReturnValue('2.0.6-txyh')
    vi.stubGlobal('__BUILD_TAG__', 'win-x64-20261227-1327Z-9a7860a')
    h.getAppConfig.mockResolvedValue({ githubProxy: 'direct' })
    h.get.mockResolvedValue({
      status: 200,
      data: 'version: 2.0.6-1-txyh\ntag: v2.0.6-1-txyh\nchangelog: first-versioned-tag\n'
    })

    await expect(autoUpdater.checkUpdate()).resolves.toEqual({
      version: '2.0.6-1-txyh',
      tag: 'v2.0.6-1-txyh',
      changelog: 'first-versioned-tag'
    })
  })
})
