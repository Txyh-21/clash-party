import {
  chmodSync,
  createWriteStream,
  createReadStream,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync
} from 'fs'
import { createHash } from 'crypto'
import { copyFile, readFile, stat, writeFile } from 'fs/promises'
import { platform } from 'os'
import { basename, join, resolve } from 'path'
import { createGunzip } from 'zlib'
import AdmZip from 'adm-zip'
import { stopCore } from '../core/manager'
import { getAppConfig } from '../config'
import { specificCoreDir } from './dirs'
import * as chromeRequest from './chromeRequest'
import { createLogger } from './logger'

const log = createLogger('GitHub')

const GITHUB_PROXIES = [
  'https://gh-proxy.org',
  'https://ghfast.top',
  'https://down.clashparty.org',
  'https://download.mihomo.party'
]
const CUSTOM_MIHOMO_REPO = 'Txyh-21/mihomo'
const CUSTOM_MIHOMO_WIN_X64_ASSET = 'mihomo-windows-amd64.exe'
const CUSTOM_GITHUB_PROXIES = ['https://gh-proxy.org', 'https://ghfast.top']
const SAFE_RELEASE_TAG_RE = /^[A-Za-z0-9._-]+$/

function cleanupTempFile(path: string): void {
  try {
    if (existsSync(path)) rmSync(path)
  } catch (error) {
    log.warn(`Failed to remove temporary file ${path}`, error)
  }
}

function buildDownloadUrls(
  githubUrl: string,
  proxyPref = '',
  proxies: string[] = GITHUB_PROXIES
): string[] {
  if (proxyPref === 'direct') return [githubUrl]
  if (proxyPref && proxyPref !== 'auto') return [`${proxyPref}/${githubUrl}`]
  return [...proxies.map((p) => `${p}/${githubUrl}`), githubUrl]
}

export interface GitHubTag {
  name: string
  zipball_url: string
  tarball_url: string
}

interface VersionCache {
  data: GitHubTag[]
  timestamp: number
}

const CACHE_EXPIRY = 5 * 60 * 1000

const GITHUB_API_CONFIG = {
  BASE_URL: 'https://api.github.com',
  API_VERSION: '2022-11-28',
  TAGS_PER_PAGE: 100
}

const PLATFORM_MAP: Record<string, string> = {
  'win32-x64': 'mihomo-windows-amd64-compatible',
  'win32-ia32': 'mihomo-windows-386',
  'win32-arm64': 'mihomo-windows-arm64',
  'darwin-x64': 'mihomo-darwin-amd64-compatible',
  'darwin-arm64': 'mihomo-darwin-arm64',
  'linux-x64': 'mihomo-linux-amd64-compatible',
  'linux-arm64': 'mihomo-linux-arm64'
}

const versionCache = new Map<string, VersionCache>()

/**
 * 获取 GitHub 仓库的标签列表（带缓存）
 * @param owner 仓库所有者
 * @param repo 仓库名称
 * @param forceRefresh 是否强制刷新缓存
 * @returns 标签列表
 */
export async function getGitHubTags(
  owner: string,
  repo: string,
  forceRefresh = false
): Promise<GitHubTag[]> {
  const cacheKey = `${owner}/${repo}`

  // 检查缓存
  if (!forceRefresh && versionCache.has(cacheKey)) {
    const cache = versionCache.get(cacheKey)
    if (cache && Date.now() - cache.timestamp < CACHE_EXPIRY) {
      log.debug(`Returning cached tags for ${owner}/${repo}`)
      return cache.data
    }
  }

  try {
    log.debug(`Fetching tags for ${owner}/${repo}`)
    const response = await chromeRequest.get<GitHubTag[]>(
      `${GITHUB_API_CONFIG.BASE_URL}/repos/${owner}/${repo}/tags?per_page=${GITHUB_API_CONFIG.TAGS_PER_PAGE}`,
      {
        headers: {
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': GITHUB_API_CONFIG.API_VERSION
        },
        responseType: 'json',
        timeout: 10000
      }
    )

    // 更新缓存
    versionCache.set(cacheKey, {
      data: response.data,
      timestamp: Date.now()
    })

    log.debug(`Successfully fetched ${response.data.length} tags for ${owner}/${repo}`)
    return response.data
  } catch (error) {
    log.error(`Failed to fetch tags for ${owner}/${repo}`, error)
    if (error instanceof Error) {
      throw new Error(`GitHub API error: ${error.message}`)
    }
    throw new Error('Failed to fetch version list')
  }
}

/**
 * 清除版本缓存
 * @param owner 仓库所有者
 * @param repo 仓库名称
 */
export function clearVersionCache(owner: string, repo: string): void {
  const cacheKey = `${owner}/${repo}`
  const hasCache = versionCache.has(cacheKey)
  versionCache.delete(cacheKey)
  log.debug(`Cache ${hasCache ? 'cleared' : 'not found'} for ${owner}/${repo}`)
}

/**
 * 下载 GitHub Release 资产
 * @param url 下载 URL
 * @param outputPath 输出路径
 */
export async function downloadGitHubAsset(
  url: string,
  outputPath: string,
  proxies: string[] = GITHUB_PROXIES
): Promise<void> {
  const { githubProxy = '' } = await getAppConfig()
  const urls = buildDownloadUrls(url, githubProxy, proxies)
  let lastError: unknown
  for (const candidate of urls) {
    try {
      log.debug(`Downloading asset from ${candidate}`)
      const response = await chromeRequest.get(candidate, {
        responseType: 'arraybuffer',
        timeout: 30000
      })
      // chromeRequest 对任何状态码都 resolve，所以这里必须自己判断。否则镜像返回的
      // 404/502 错误页会被当成下载成功写进内核文件，而且直接 return、不再尝试后续镜像。
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`)
      }
      await writeFile(outputPath, Buffer.from(response.data as Buffer))
      log.debug(`Successfully downloaded asset to ${outputPath}`)
      return
    } catch (error) {
      log.warn(`Download failed from ${candidate}, trying next`, error)
      lastError = error
    }
  }
  log.error(`Failed to download asset from all sources`, lastError)
  throw lastError instanceof Error
    ? new Error(`Download error: ${lastError.message}`)
    : new Error('Failed to download core file')
}

/**
 * 安装特定版本的 mihomo 核心
 * @param version 版本号
 */
export async function installMihomoCore(version: string): Promise<void> {
  try {
    log.info(`Installing mihomo core version ${version}`)

    const plat = platform()
    const arch = process.arch

    // 映射平台和架构到 GitHub Release 文件名
    const key = `${plat}-${arch}`
    const name = PLATFORM_MAP[key]

    if (!name) {
      throw new Error(`Unsupported platform "${plat}-${arch}"`)
    }

    const isWin = plat === 'win32'
    const urlExt = isWin ? 'zip' : 'gz'
    const downloadURL = `https://github.com/MetaCubeX/mihomo/releases/download/${version}/${name}-${version}.${urlExt}`

    const coreDir = specificCoreDir()
    mkdirSync(coreDir, { recursive: true })
    const tempZip = join(coreDir, `temp-core.${urlExt}`)
    const exeFile = `${name}${isWin ? '.exe' : ''}`
    const targetFile = `mihomo-specific${isWin ? '.exe' : ''}`
    const targetPath = join(coreDir, targetFile)

    // 如果目标文件已存在，先停止核心
    if (existsSync(targetPath)) {
      log.debug('Stopping core before extracting new core file')
      // 先停止核心
      await stopCore(true)
    }

    // 下载文件
    await downloadGitHubAsset(downloadURL, tempZip)

    // 解压文件
    if (urlExt === 'zip') {
      log.debug(`Extracting ZIP file ${tempZip}`)
      const zip = new AdmZip(tempZip)
      const entries = zip.getEntries()
      const entry = entries.find((e) => e.entryName.includes(exeFile))

      if (entry) {
        zip.extractEntryTo(entry, coreDir, false, true, false, targetFile)
        log.debug(`Successfully extracted ${exeFile} to ${targetPath}`)
      } else {
        throw new Error(`Executable file not found in zip: ${exeFile}`)
      }
    } else {
      // 处理.gz 文件
      // 先解压到临时文件再原子替换：直接往 targetPath 写的话，解压中途失败
      // 会把原本可用的内核截断成半个文件，用户连回退都没得回退。
      log.debug(`Extracting GZ file ${tempZip}`)
      const stagingPath = `${targetPath}.download`
      const readStream = createReadStream(tempZip)
      const writeStream = createWriteStream(stagingPath)

      try {
        await new Promise<void>((resolve, reject) => {
          const gunzip = createGunzip()
          const onError = (error: Error): void => {
            log.error('Gzip decompression failed', error)
            readStream.destroy()
            gunzip.destroy()
            writeStream.destroy()
            reject(new Error(`Gzip decompression failed: ${error.message}`))
          }

          readStream.on('error', onError)
          gunzip.on('error', onError)
          writeStream.on('error', onError)

          readStream
            .pipe(gunzip)
            .pipe(writeStream)
            .on('finish', () => {
              log.debug('Gunzip finished')
              resolve()
            })
        })

        // 用 chmodSync 而不是拼 shell 命令：macOS 的数据目录是
        // ~/Library/Application Support/... ，路径里带空格，未加引号的
        // `chmod 755 <path>` 必然失败，而失败只被 warn 掉，用户拿到的是
        // 一个没有执行权限的内核，表现为「装好了但起不来」。
        chmodSync(stagingPath, 0o755)
        log.debug('Chmod binary finished')
        renameSync(stagingPath, targetPath)
      } catch (error) {
        try {
          if (existsSync(stagingPath)) rmSync(stagingPath)
        } catch {
          // ignore
        }
        throw error
      }
    }

    // 清理临时文件
    log.debug(`Cleaning up temporary file ${tempZip}`)
    cleanupTempFile(tempZip)

    log.info(`Successfully installed mihomo core version ${version}`)
  } catch (error) {
    // 解压失败时下载的压缩包会一直留在内核目录里，每次重试再落一份
    cleanupTempFile(join(specificCoreDir(), `temp-core.zip`))
    cleanupTempFile(join(specificCoreDir(), `temp-core.gz`))
    log.error('Failed to install mihomo core', error)
    throw new Error(
      `Failed to install core: ${error instanceof Error ? error.message : String(error)}`
    )
  }
}

export async function installLocalMihomoCore(sourcePath: string): Promise<string> {
  if (typeof sourcePath !== 'string' || !sourcePath.trim()) {
    throw new Error('Core file path is empty')
  }
  const sourceStat = await stat(sourcePath)
  if (!sourceStat.isFile()) {
    throw new Error('Selected path is not a file')
  }
  if (sourceStat.size === 0) {
    throw new Error('Selected core file is empty')
  }

  const isWin = platform() === 'win32'
  const coreDir = specificCoreDir()
  const targetFile = `mihomo-specific${isWin ? '.exe' : ''}`
  const targetPath = join(coreDir, targetFile)
  const fileName = basename(sourcePath)

  const resolvedSource = resolve(sourcePath)
  const resolvedTarget = resolve(targetPath)
  const isSameFile = isWin
    ? resolvedSource.toLowerCase() === resolvedTarget.toLowerCase()
    : resolvedSource === resolvedTarget
  if (isSameFile) {
    if (!isWin) chmodSync(targetPath, 0o755)
    log.info(`Local mihomo core already in place: ${fileName}`)
    return fileName
  }

  mkdirSync(coreDir, { recursive: true })
  const stagingPath = `${targetPath}.import`
  try {
    await copyFile(sourcePath, stagingPath)
    if (!isWin) chmodSync(stagingPath, 0o755)
    if (existsSync(targetPath)) {
      log.debug('Stopping core before replacing with local core file')
      await stopCore(true)
    }
    renameSync(stagingPath, targetPath)
    log.info(`Successfully imported local mihomo core: ${fileName}`)
    return fileName
  } catch (error) {
    cleanupTempFile(stagingPath)
    log.error('Failed to import local mihomo core', error)
    throw new Error(
      `Failed to import local core: ${error instanceof Error ? error.message : String(error)}`
    )
  }
}

interface GitHubReleaseAsset {
  name?: string
  browser_download_url?: string
  digest?: string
}

interface GitHubReleaseItem {
  tag_name?: string
  name?: string
  draft?: boolean
  prerelease?: boolean
  assets?: GitHubReleaseAsset[]
}

export interface CustomMihomoRelease {
  tag: string
  name: string
  assetName: string
  downloadUrl: string
  sha256Url?: string
  sha256Digest?: string
}

function parseExpectedSha256(content: string, assetName: string): string | undefined {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  for (const line of lines) {
    const match = line.match(/^([a-f\d]{64})\s+\*?(.+)$/i)
    if (match && basename(match[2].replace(/\\/g, '/')) === assetName) {
      return match[1].toLowerCase()
    }
  }
  if (lines.length === 1) {
    const token = lines[0].split(/\s+/)[0]
    if (/^[a-f\d]{64}$/i.test(token)) return token.toLowerCase()
  }
  return undefined
}

function parseCustomMihomoReleaseFromChecksums(content: string): CustomMihomoRelease | undefined {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  for (const line of lines) {
    const match = line.match(/^([a-f\d]{64})\s+\*?(.+)$/i)
    if (!match) continue
    const digest = match[1].toLowerCase()
    const fileName = basename(match[2].replace(/\\/g, '/'))
    const zipMatch = fileName.match(/^mihomo-windows-amd64-(.+)\.zip$/i)
    if (!zipMatch) continue
    const tag = zipMatch[1].trim()
    if (!tag || tag === '.' || tag === '..' || !SAFE_RELEASE_TAG_RE.test(tag)) {
      continue
    }
    const baseUrl = `https://github.com/${CUSTOM_MIHOMO_REPO}/releases/download/${encodeURIComponent(tag)}`
    return {
      tag,
      name: tag,
      assetName: fileName,
      downloadUrl: `${baseUrl}/${fileName}`,
      sha256Url: `${baseUrl}/SHA256SUMS.txt`,
      sha256Digest: digest
    }
  }
  return undefined
}

async function getLatestCustomMihomoReleaseFromChecksums(): Promise<CustomMihomoRelease> {
  const { githubProxy = '' } = await getAppConfig()
  const sumsUrl = `https://github.com/${CUSTOM_MIHOMO_REPO}/releases/latest/download/SHA256SUMS.txt`
  const urls = buildDownloadUrls(sumsUrl, githubProxy, CUSTOM_GITHUB_PROXIES)
  let lastError: unknown
  for (const url of urls) {
    try {
      const response = await chromeRequest.get<string>(url, {
        responseType: 'text',
        timeout: 10000
      })
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`)
      }
      if (typeof response.data !== 'string') {
        throw new Error('Invalid SHA256SUMS.txt response body')
      }
      const parsed = parseCustomMihomoReleaseFromChecksums(response.data)
      if (!parsed) {
        throw new Error('No versioned Windows amd64 archive found in SHA256SUMS.txt')
      }
      return parsed
    } catch (error) {
      lastError = error
      log.warn(`Failed to read latest custom mihomo release from ${url}`, error)
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`Failed to fetch SHA256SUMS.txt for ${CUSTOM_MIHOMO_REPO}`)
}

export async function getLatestCustomMihomoRelease(): Promise<CustomMihomoRelease> {
  try {
    return await getLatestCustomMihomoReleaseFromChecksums()
  } catch (error) {
    log.warn(
      `Failed to resolve latest ${CUSTOM_MIHOMO_REPO} release from SHA256SUMS.txt, falling back to GitHub API`,
      error
    )
  }

  const response = await chromeRequest.get<GitHubReleaseItem>(
    `${GITHUB_API_CONFIG.BASE_URL}/repos/${CUSTOM_MIHOMO_REPO}/releases/latest`,
    {
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': GITHUB_API_CONFIG.API_VERSION
      },
      responseType: 'json',
      timeout: 10000
    }
  )
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`HTTP ${response.status} ${response.statusText}`)
  }
  const release = response.data
  if (!release || release.draft || release.prerelease || typeof release.tag_name !== 'string') {
    throw new Error(`Invalid latest release from ${CUSTOM_MIHOMO_REPO}`)
  }

  const assets = Array.isArray(release.assets) ? release.assets : []
  const exactZipName = `mihomo-windows-amd64-${release.tag_name}.zip`
  const selectedAsset =
    assets.find((asset) => asset?.name === exactZipName) ||
    assets.find(
      (asset) =>
        typeof asset?.name === 'string' && /^mihomo-windows-amd64.*\.zip$/i.test(asset.name)
    ) ||
    assets.find((asset) => asset?.name === CUSTOM_MIHOMO_WIN_X64_ASSET)
  if (!selectedAsset?.browser_download_url || typeof selectedAsset.name !== 'string') {
    throw new Error(
      `Latest release ${release.tag_name} in ${CUSTOM_MIHOMO_REPO} is missing ${CUSTOM_MIHOMO_WIN_X64_ASSET} or zip archive`
    )
  }
  const sha256Asset =
    assets.find((asset) => asset?.name === `${selectedAsset.name}.sha256`) ||
    assets.find((asset) => asset?.name === 'SHA256SUMS.txt')
  const digestMatch =
    typeof selectedAsset.digest === 'string'
      ? selectedAsset.digest.match(/^sha256:([a-f\d]{64})$/i)
      : null
  return {
    tag: release.tag_name,
    name: typeof release.name === 'string' ? release.name : release.tag_name,
    assetName: selectedAsset.name,
    downloadUrl: selectedAsset.browser_download_url,
    sha256Url: sha256Asset?.browser_download_url,
    sha256Digest: digestMatch ? digestMatch[1].toLowerCase() : undefined
  }
}

export interface CurrentCustomMihomoCore {
  core?: string
  specificVersion?: string
  runningVersion?: string
}

export interface CustomMihomoInstallResult {
  tag: string
  updated: boolean
}

function matchesReleaseTag(versionStr: string | undefined, tag: string): boolean {
  if (!versionStr) return false
  const normalizedVer = versionStr.trim().toLowerCase()
  const normalizedTag = tag.trim().toLowerCase()
  return normalizedVer === normalizedTag || normalizedVer.startsWith(`${normalizedTag}-`)
}

export async function installLatestCustomMihomoCore(
  current?: CurrentCustomMihomoCore
): Promise<CustomMihomoInstallResult> {
  const plat = platform()
  const arch = process.arch
  if (plat !== 'win32' || arch !== 'x64') {
    throw new Error(`Unsupported platform "${plat}-${arch}" for ${CUSTOM_MIHOMO_REPO}`)
  }

  const release = await getLatestCustomMihomoRelease()
  if (release.tag === '.' || release.tag === '..' || !SAFE_RELEASE_TAG_RE.test(release.tag)) {
    throw new Error(`Invalid release tag: ${release.tag}`)
  }

  const alreadyUpToDate =
    (current?.core === 'mihomo-specific' && current.specificVersion === release.tag) ||
    matchesReleaseTag(current?.runningVersion, release.tag)
  if (alreadyUpToDate) {
    log.info(`Custom mihomo core is already up to date: ${release.tag}`)
    return { tag: release.tag, updated: false }
  }

  const coreDir = specificCoreDir()
  mkdirSync(coreDir, { recursive: true })
  const targetPath = join(coreDir, 'mihomo-specific.exe')
  const isZip = release.assetName.toLowerCase().endsWith('.zip')
  const downloadPath = isZip ? `${targetPath}.download.zip` : `${targetPath}.download`
  const stagingPath = `${targetPath}.download`
  const sha256TempPath = `${stagingPath}.sha256`

  try {
    log.info(
      `Downloading custom mihomo core ${release.tag} (${release.assetName}) from ${release.downloadUrl}`
    )
    await downloadGitHubAsset(release.downloadUrl, downloadPath, CUSTOM_GITHUB_PROXIES)

    let expectedHash = release.sha256Digest
    if (!expectedHash && release.sha256Url) {
      await downloadGitHubAsset(release.sha256Url, sha256TempPath, CUSTOM_GITHUB_PROXIES)
      expectedHash = parseExpectedSha256(await readFile(sha256TempPath, 'utf8'), release.assetName)
      if (!expectedHash) {
        throw new Error(
          `No SHA-256 checksum found for ${release.assetName} in ${release.sha256Url}`
        )
      }
    }

    if (expectedHash) {
      const actualHash = createHash('sha256')
        .update(await readFile(downloadPath))
        .digest('hex')
      if (actualHash.toLowerCase() !== expectedHash.toLowerCase()) {
        throw new Error(
          `SHA-256 mismatch for ${release.tag}: expected ${expectedHash}, got ${actualHash}`
        )
      }
    }

    if (isZip) {
      const zip = new AdmZip(downloadPath)
      const entry = zip
        .getEntries()
        .find(
          (e) =>
            !e.isDirectory &&
            (e.entryName === CUSTOM_MIHOMO_WIN_X64_ASSET ||
              e.entryName.replace(/\\/g, '/').endsWith(`/${CUSTOM_MIHOMO_WIN_X64_ASSET}`))
        )
      if (!entry) {
        throw new Error(
          `Executable ${CUSTOM_MIHOMO_WIN_X64_ASSET} not found in ${release.assetName}`
        )
      }
      await writeFile(stagingPath, entry.getData())
    }

    if (existsSync(targetPath)) {
      log.debug('Stopping core before replacing with latest custom core file')
      await stopCore(true)
    }
    renameSync(stagingPath, targetPath)
    log.info(`Successfully installed custom mihomo core ${release.tag}`)
    return { tag: release.tag, updated: true }
  } catch (error) {
    cleanupTempFile(stagingPath)
    log.error('Failed to install latest custom mihomo core', error)
    throw new Error(
      `Failed to install custom core: ${error instanceof Error ? error.message : String(error)}`
    )
  } finally {
    if (isZip) cleanupTempFile(downloadPath)
    cleanupTempFile(sha256TempPath)
  }
}
