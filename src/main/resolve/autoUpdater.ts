import { copyFile, readdir, readFile, rename, rm, writeFile } from 'fs/promises'
import path from 'path'
import { existsSync } from 'fs'
import os from 'os'
import { exec, execSync, spawn } from 'child_process'
import { promisify } from 'util'
import { createHash } from 'crypto'
import { app, shell } from 'electron'
import i18next from 'i18next'
import { mainWindow } from '../window'
import { appLogger } from '../utils/logger'
import { dataDir, exeDir, exePath, isPortable, resourcesFilesDir } from '../utils/dirs'
import { getAppConfig, getControledMihomoConfig } from '../config'
import { DEFAULT_MIHOMO_PORTS } from '../../shared/appConfig'
import { checkAdminPrivileges } from '../core/manager'
import { parse } from '../utils/yaml'
import * as chromeRequest from '../utils/chromeRequest'
import { downloadWithBlockMap } from './differentialUpdater'

const UPDATE_REPO = 'Txyh-21/clash-party'
const GITHUB_PROXIES = ['https://gh-proxy.org', 'https://ghfast.top']
const SAFE_RELEASE_TAG_RE = /^[A-Za-z0-9._-]+$/
const BUILD_TAG_TIMESTAMP_RE = /^win-x64-(\d{8})-(\d{4})Z-([a-f0-9]+)$/i
const UPDATER_BASE_META_FILE = 'updater-base.json'

interface UpdaterBaseMeta {
  tag: string
  file: string
  localFile: string
  blockmapFile?: string
}

let updateInstallPromise: Promise<void> | undefined

interface GitHubReleaseAsset {
  name: string
  digest?: string
}

interface GitHubRelease {
  assets?: GitHubReleaseAsset[]
}

function buildDownloadUrls(githubUrl: string, proxyPref = ''): string[] {
  if (proxyPref === 'direct') return [githubUrl]
  if (proxyPref && proxyPref !== 'auto') return [`${proxyPref}/${githubUrl}`]
  // auto: try each proxy then fall back to direct
  return [...GITHUB_PROXIES.map((p) => `${p}/${githubUrl}`), githubUrl]
}

async function tryDownload(
  urls: string[],
  options: Parameters<typeof chromeRequest.get>[1]
): Promise<Awaited<ReturnType<typeof chromeRequest.get>>> {
  let lastError: unknown
  for (const url of urls) {
    try {
      const res = await chromeRequest.get(url, options)
      // 代理源限流/失效时会以 200 以外的状态返回错误页，必须当作失败才能继续尝试下一个源
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`Request failed with status ${res.status}: ${url}`)
      }
      return res
    } catch (e) {
      lastError = e
    }
  }
  throw lastError
}

type UpdaterProxy = { protocol: 'http'; host: string; port: number } | false

// 用户关闭混合端口时配置里写的是 0（不是 undefined），解构默认值挡不住。
// 直接拿 0 去拼代理会打到 127.0.0.1:0，检查更新和下载更新都必然失败，
// 所以端口未启用时要显式走直连。
function updaterProxy(mixedPort: number): UpdaterProxy {
  return mixedPort ? { protocol: 'http', host: '127.0.0.1', port: mixedPort } : false
}

function getCurrentBuildTag(): string {
  return typeof __BUILD_TAG__ === 'string' ? __BUILD_TAG__.trim() : ''
}

function resolveReleaseTag(version: string, tag?: string): string {
  const releaseTag = tag?.trim() || `v${version}`
  if (releaseTag === '.' || releaseTag === '..' || !SAFE_RELEASE_TAG_RE.test(releaseTag)) {
    throw new Error(`Invalid release tag: ${releaseTag}`)
  }
  return releaseTag
}

function parseBuildTimestamp(tag: string): string | null {
  const match = tag.match(BUILD_TAG_TIMESTAMP_RE)
  return match ? `${match[1]}${match[2]}` : null
}

function isNewerRelease(
  latest: IAppVersion,
  currentVersion: string,
  currentBuildTag: string
): boolean {
  const versionCmp = compareVersions(latest.version, currentVersion)
  if (versionCmp !== 0) return versionCmp > 0

  const latestTag = latest.tag?.trim()
  if (!latestTag || !currentBuildTag || latestTag === currentBuildTag) return false

  const latestTs = parseBuildTimestamp(latestTag)
  const currentTs = parseBuildTimestamp(currentBuildTag)
  if (latestTs && currentTs && latestTs !== currentTs) {
    return latestTs > currentTs
  }
  return true
}

async function getGitHubAssetSha256(
  releaseTag: string,
  file: string,
  proxy: UpdaterProxy
): Promise<string> {
  const encodedTag = encodeURIComponent(releaseTag)
  const res = await chromeRequest.get<GitHubRelease>(
    `https://api.github.com/repos/${UPDATE_REPO}/releases/tags/${encodedTag}`,
    {
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28'
      },
      proxy,
      timeout: 5000,
      responseType: 'json'
    }
  )
  const digest = res.data.assets?.find((asset) => asset.name === file)?.digest
  const match = digest?.match(/^sha256:([a-f\d]{64})$/i)
  if (!match) {
    throw new Error(`GitHub Release does not provide a SHA-256 digest for "${file}"`)
  }
  return match[1].toLowerCase()
}

export async function checkUpdate(): Promise<IAppVersion | undefined> {
  const [{ 'mixed-port': mixedPort = DEFAULT_MIHOMO_PORTS.mixed }, { githubProxy = '' }] =
    await Promise.all([getControledMihomoConfig(), getAppConfig()])
  const githubUrl = `https://github.com/${UPDATE_REPO}/releases/latest/download/latest.yml`
  const res = await tryDownload(buildDownloadUrls(githubUrl, githubProxy), {
    headers: { 'Content-Type': 'application/octet-stream' },
    proxy: updaterProxy(mixedPort),
    responseType: 'text'
  })
  const latest = parse(res.data as string) as IAppVersion
  // 错误页也能被 YAML 解析成对象（如 `404: Not Found`），不校验会让 compareVersions 崩在 undefined.replace
  if (!latest || typeof latest.version !== 'string') {
    throw new Error('Invalid latest.yml from update source')
  }
  if (latest.tag !== undefined && typeof latest.tag !== 'string') {
    throw new Error('Invalid release tag in latest.yml from update source')
  }
  const currentVersion = app.getVersion()
  const currentBuildTag = getCurrentBuildTag()
  if (isNewerRelease(latest, currentVersion, currentBuildTag)) {
    return latest
  } else {
    return undefined
  }
}

function parseTxyhRevision(version: string): number | null {
  const trimmed = version.trim()
  const indexedMatch = trimmed.match(/-(\d+)-txyh$/i)
  if (indexedMatch) return parseInt(indexedMatch[1], 10)
  const legacyMatch = trimmed.match(/-txyh(?:\.(\d+))?$/i)
  if (legacyMatch) return legacyMatch[1] ? parseInt(legacyMatch[1], 10) : 1
  return null
}

// 1:新 -1:旧 0:相同
function compareVersions(a: string, b: string): number {
  const parsePart = (part: string) => {
    const num = parseInt(part, 10)
    return isNaN(num) ? 0 : num
  }
  const parseBase = (version: string) =>
    version.trim().replace(/^v/i, '').split('-')[0].split('.').map(parsePart)
  const v1 = parseBase(a)
  const v2 = parseBase(b)
  for (let i = 0; i < Math.max(v1.length, v2.length); i++) {
    const num1 = v1[i] || 0
    const num2 = v2[i] || 0
    if (num1 > num2) return 1
    if (num1 < num2) return -1
  }
  const rev1 = parseTxyhRevision(a)
  const rev2 = parseTxyhRevision(b)
  if (rev1 !== null && rev2 !== null && rev1 !== rev2) {
    return rev1 > rev2 ? 1 : -1
  }
  return 0
}

export function downloadAndInstallUpdate(version: string, releaseTag?: string): Promise<void> {
  if (updateInstallPromise) return updateInstallPromise

  updateInstallPromise = installUpdate(version, releaseTag).catch((error) => {
    updateInstallPromise = undefined
    throw error
  })
  return updateInstallPromise
}

function isSafeSingleFileName(name: string | undefined): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    SAFE_RELEASE_TAG_RE.test(name)
  )
}

function buildRangeCandidateUrls(githubUrl: string, proxyPref = ''): string[] {
  if (proxyPref === 'direct') return [githubUrl]
  if (proxyPref && proxyPref !== 'auto') return [`${proxyPref}/${githubUrl}`]
  // Prefer direct GitHub CDN first because third-party proxies do not always honor HTTP Range/206.
  return [githubUrl, ...GITHUB_PROXIES.map((p) => `${p}/${githubUrl}`)]
}

async function tryDownloadBuffer(
  urls: string[],
  proxy: UpdaterProxy,
  timeout = 15000
): Promise<Buffer | undefined> {
  try {
    const res = await tryDownload(urls, { proxy, responseType: 'arraybuffer', timeout })
    return Buffer.from(res.data as ArrayBuffer)
  } catch {
    return undefined
  }
}

function createRangeDownloader(
  githubUrl: string,
  githubProxy: string,
  proxy: UpdaterProxy
): (start: number, end: number) => Promise<Buffer> {
  let candidateUrls = buildRangeCandidateUrls(githubUrl, githubProxy)
  return async (start: number, end: number): Promise<Buffer> => {
    const expectedLen = end - start + 1
    let lastError: unknown
    for (const url of candidateUrls) {
      try {
        const res = await chromeRequest.get(url, {
          proxy,
          responseType: 'arraybuffer',
          timeout: 30000,
          headers: { Range: `bytes=${start}-${end}` }
        })
        if (res.status !== 206) {
          throw new Error(`Expected HTTP 206 for Range request, got ${res.status}: ${url}`)
        }
        const buf = Buffer.from(res.data as ArrayBuffer)
        if (buf.length !== expectedLen) {
          throw new Error(
            `Range size mismatch for ${url}: expected ${expectedLen}, got ${buf.length}`
          )
        }
        // Pin the working URL so subsequent ranges avoid retrying failing mirrors.
        candidateUrls = [url]
        return buf
      } catch (e) {
        lastError = e
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(`Range request failed for bytes=${start}-${end}`)
  }
}

async function loadUpdaterBaseMeta(): Promise<UpdaterBaseMeta | undefined> {
  try {
    const metaPath = path.join(dataDir(), UPDATER_BASE_META_FILE)
    if (!existsSync(metaPath)) return undefined
    const parsed = JSON.parse(await readFile(metaPath, 'utf8')) as Partial<UpdaterBaseMeta>
    if (
      !isSafeSingleFileName(parsed.tag) ||
      !isSafeSingleFileName(parsed.file) ||
      !isSafeSingleFileName(parsed.localFile)
    ) {
      return undefined
    }
    const basePath = path.join(dataDir(), parsed.localFile)
    if (!existsSync(basePath)) return undefined
    return {
      tag: parsed.tag,
      file: parsed.file,
      localFile: parsed.localFile,
      blockmapFile: isSafeSingleFileName(parsed.blockmapFile) ? parsed.blockmapFile : undefined
    }
  } catch {
    return undefined
  }
}

async function saveUpdaterBaseMeta(
  meta: UpdaterBaseMeta,
  previousMeta: UpdaterBaseMeta | undefined,
  blockmapBuffer: Buffer | undefined
): Promise<void> {
  try {
    if (blockmapBuffer && meta.blockmapFile) {
      await writeFile(path.join(dataDir(), meta.blockmapFile), blockmapBuffer)
    }
    await writeFile(path.join(dataDir(), UPDATER_BASE_META_FILE), JSON.stringify(meta, null, 2))
    const keep = new Set(
      [
        meta.localFile,
        meta.blockmapFile,
        previousMeta?.localFile,
        previousMeta?.blockmapFile
      ].filter((name): name is string => Boolean(name))
    )
    const entries = await readdir(dataDir())
    for (const entry of entries) {
      if (keep.has(entry)) continue
      const isOldInstaller = /^.*clash-party-windows-.*-setup\.exe(?:\.blockmap)?$/i.test(entry)
      if (isOldInstaller) {
        await rm(path.join(dataDir(), entry), { force: true }).catch(() => {})
      }
    }
  } catch (e) {
    await appLogger.warn('Failed to persist differential updater metadata', e)
  }
}

async function installUpdate(version: string, tag?: string): Promise<void> {
  const resolvedTag = resolveReleaseTag(version, tag)
  const [{ 'mixed-port': mixedPort = DEFAULT_MIHOMO_PORTS.mixed }, { githubProxy = '' }] =
    await Promise.all([getControledMihomoConfig(), getAppConfig()])
  const githubBase = `https://github.com/${UPDATE_REPO}/releases/download/${encodeURIComponent(resolvedTag)}/`
  const fileMap = {
    'win32-x64': `clash-party-windows-${version}-x64-setup.exe`,
    'win32-ia32': `clash-party-windows-${version}-ia32-setup.exe`,
    'win32-arm64': `clash-party-windows-${version}-arm64-setup.exe`,
    'darwin-x64': `clash-party-macos-${version}-x64.pkg`,
    'darwin-arm64': `clash-party-macos-${version}-arm64.pkg`
  }
  let file = fileMap[`${process.platform}-${process.arch}`]
  if (isPortable()) {
    file = file.replace('-setup.exe', '-portable.7z')
  }
  if (!file) {
    throw new Error(i18next.t('common.error.autoUpdateNotSupported'))
  }
  if (process.platform === 'win32' && parseInt(os.release()) < 10) {
    file = file.replace('windows', 'win7')
  }
  if (process.platform === 'darwin') {
    const productVersion = execSync('sw_vers -productVersion', { encoding: 'utf8' })
      .toString()
      .trim()
    if (parseInt(productVersion) < 11) {
      file = file.replace('macos', 'catalina')
    }
  }
  const localFile = tag?.trim() ? `${resolvedTag}-${file}` : file
  const localPath = path.join(dataDir(), localFile)
  const partialPath = `${localPath}.partial`
  const blockmapFile = file.endsWith('.exe') ? `${localFile}.blockmap` : undefined
  const proxy = updaterProxy(mixedPort)
  try {
    if (!existsSync(localPath)) {
      let expectedHash: string
      try {
        const sha256Res = await tryDownload(
          buildDownloadUrls(`${githubBase}${file}.sha256`, githubProxy),
          { proxy, responseType: 'text' }
        )
        const candidate = (sha256Res.data as string).trim().split(/\s+/)[0]
        if (!/^[a-f\d]{64}$/i.test(candidate)) {
          throw new Error(`Invalid SHA-256 checksum content for "${file}"`)
        }
        expectedHash = candidate.toLowerCase()
      } catch (e) {
        await appLogger.warn(
          'Failed to get update SHA-256 from release checksum file, falling back to GitHub API',
          e
        )
        expectedHash = await getGitHubAssetSha256(resolvedTag, file, proxy)
      }

      let lastPercent = -1
      const sendProgress = (loaded: number, total: number): void => {
        const percent = Math.round((loaded / total) * 100)
        if (percent <= lastPercent) return
        lastPercent = percent
        mainWindow?.webContents.send('updateDownloadProgress', {
          status: 'downloading',
          percent
        })
      }

      let newBlockMapBuffer: Buffer | undefined
      let downloadedDifferentially = false
      const baseMeta = file.endsWith('.exe') ? await loadUpdaterBaseMeta() : undefined

      if (file.endsWith('.exe') && baseMeta && baseMeta.localFile !== localFile) {
        try {
          const oldInstallerPath = path.join(dataDir(), baseMeta.localFile)
          newBlockMapBuffer = await tryDownloadBuffer(
            buildDownloadUrls(`${githubBase}${file}.blockmap`, githubProxy),
            proxy
          )
          let oldBlockMapBuffer: Buffer | undefined
          if (baseMeta.blockmapFile) {
            const oldBlockMapPath = path.join(dataDir(), baseMeta.blockmapFile)
            if (existsSync(oldBlockMapPath)) {
              oldBlockMapBuffer = await readFile(oldBlockMapPath).catch(() => undefined)
            }
          }
          if (!oldBlockMapBuffer) {
            const oldBlockMapUrl = `https://github.com/${UPDATE_REPO}/releases/download/${encodeURIComponent(baseMeta.tag)}/${baseMeta.file}.blockmap`
            oldBlockMapBuffer = await tryDownloadBuffer(
              buildDownloadUrls(oldBlockMapUrl, githubProxy),
              proxy
            )
          }
          if (oldBlockMapBuffer && newBlockMapBuffer) {
            const diffResult = await downloadWithBlockMap({
              oldInstallerPath,
              oldBlockMapBuffer,
              newBlockMapBuffer,
              outputPath: partialPath,
              expectedSha256: expectedHash,
              downloadRange: createRangeDownloader(`${githubBase}${file}`, githubProxy, proxy),
              onProgress: sendProgress
            })
            mainWindow?.webContents.send('updateDownloadProgress', { status: 'verifying' })
            await rename(partialPath, localPath)
            downloadedDifferentially = true
            await appLogger.info(
              `Differential update succeeded: downloaded ${(diffResult.downloadBytes / 1024 / 1024).toFixed(2)} MB / ${(diffResult.totalSize / 1024 / 1024).toFixed(2)} MB`
            )
          }
        } catch (diffError) {
          await rm(partialPath, { force: true }).catch(() => {})
          await appLogger.warn(
            'Differential update failed, falling back to full installer download',
            diffError
          )
          lastPercent = -1
        }
      }

      if (!downloadedDifferentially) {
        // 进度只允许单调递增，避免多代理重试导致进度回退抽搐
        const res = await tryDownload(buildDownloadUrls(`${githubBase}${file}`, githubProxy), {
          responseType: 'arraybuffer',
          timeout: 0,
          proxy,
          headers: { 'Content-Type': 'application/octet-stream' },
          onProgress: sendProgress
        })
        mainWindow?.webContents.send('updateDownloadProgress', { status: 'verifying' })
        const fileBuffer = Buffer.from(res.data as ArrayBuffer)
        const actualHash = createHash('sha256').update(fileBuffer).digest('hex')
        if (actualHash.toLowerCase() !== expectedHash.toLowerCase()) {
          throw new Error(
            `File integrity check failed: expected ${expectedHash}, got ${actualHash}`
          )
        }
        await writeFile(localPath, fileBuffer)
      }

      if (file.endsWith('.exe')) {
        if (!newBlockMapBuffer) {
          newBlockMapBuffer = await tryDownloadBuffer(
            buildDownloadUrls(`${githubBase}${file}.blockmap`, githubProxy),
            proxy
          )
        }
        await saveUpdaterBaseMeta(
          {
            tag: resolvedTag,
            file,
            localFile,
            blockmapFile: newBlockMapBuffer ? blockmapFile : undefined
          },
          baseMeta,
          newBlockMapBuffer
        )
      }
    }
    if (file.endsWith('.exe')) {
      try {
        const installerPath = localPath
        const installerArgs = ['/S', '--updated', '--force-run']
        const isAdmin = await checkAdminPrivileges()

        if (isAdmin) {
          await appLogger.info('Running installer with existing admin privileges')
          spawn(installerPath, installerArgs, {
            detached: true,
            stdio: 'ignore'
          }).unref()
        } else {
          // 提升权限安装
          const escapedPath = installerPath.replace(/'/g, "''")
          const argsString = installerArgs.map((arg) => arg.replace(/'/g, "''")).join("', '")

          const command = `powershell -NoProfile -Command "Start-Process -FilePath '${escapedPath}' -ArgumentList '${argsString}' -Verb RunAs -WindowStyle Hidden"`

          await appLogger.info('Starting installer with elevated privileges')

          const execPromise = promisify(exec)
          await execPromise(command, { windowsHide: true })

          await appLogger.info('Installer started successfully with elevation')
        }
        app.quit()
      } catch (installerError) {
        await appLogger.error('Failed to start installer, trying fallback', installerError)

        // Fallback: 尝试使用 shell.openPath 打开安装包
        try {
          const openError = await shell.openPath(localPath)
          if (openError) throw new Error(openError)
          await appLogger.info('Opened installer with shell.openPath as fallback')
        } catch (fallbackError) {
          await appLogger.error('Fallback method also failed', fallbackError)
          const installerErrorMessage =
            installerError instanceof Error ? installerError.message : String(installerError)
          const fallbackErrorMessage =
            fallbackError instanceof Error ? fallbackError.message : String(fallbackError)
          throw new Error(
            `Failed to execute installer: ${installerErrorMessage}. Fallback also failed: ${fallbackErrorMessage}`
          )
        }
      }
    }
    if (file.endsWith('.7z')) {
      await copyFile(path.join(resourcesFilesDir(), '7za.exe'), path.join(dataDir(), '7za.exe'))
      spawn(
        'cmd',
        [
          '/C',
          `"timeout /t 2 /nobreak >nul && "${path.join(dataDir(), '7za.exe')}" x -o"${exeDir()}" -y "${localPath}" & start "" "${exePath()}""`
        ],
        {
          shell: true,
          detached: true
        }
      ).unref()
      app.quit()
    }
    if (file.endsWith('.pkg')) {
      try {
        const execPromise = promisify(exec)
        const shell = `installer -pkg ${localPath.replace(' ', '\\\\ ')} -target /`
        const command = `do shell script "${shell}" with administrator privileges`
        await execPromise(`osascript -e '${command}'`)
        app.relaunch()
        app.quit()
      } catch {
        shell.openPath(localPath)
      }
    }
  } catch (e) {
    await appLogger.error('Failed to download or install update', e)
    await rm(localPath, { force: true }).catch((removeError) =>
      appLogger.warn('Failed to remove failed update file', removeError)
    )
    throw e
  }
}
