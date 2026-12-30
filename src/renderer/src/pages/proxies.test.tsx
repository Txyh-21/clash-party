import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Proxies, { applyDelayResults, getProxyKey } from './proxies'

const { hooks, groupsState, ipc } = vi.hoisted(() => ({
  hooks: {
    state: [] as unknown[],
    refs: [] as Array<{ current: unknown }>,
    effects: [] as Array<{ deps?: unknown[]; cleanup?: void | (() => void) }>,
    stateCursor: 0,
    refCursor: 0,
    effectCursor: 0,
    setStateCalls: [] as Array<{ slot: number; mounted: boolean }>,
    mounted: true
  },
  groupsState: {
    groups: [] as IMihomoMixedGroup[],
    mutate: vi.fn()
  },
  ipc: {
    getImageDataURL: vi.fn(),
    mihomoChangeProxy: vi.fn(),
    mihomoCloseAllConnections: vi.fn(),
    mihomoProxyDelay: vi.fn(),
    getLocalConfig: vi.fn(),
    reorderLocalProxyGroups: vi.fn(),
    removeLocalProxyGroup: vi.fn()
  }
}))

function depsEqual(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return false
  return prev.every((value, index) => Object.is(value, next[index]))
}

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useState(initial: unknown) {
    const slot = hooks.stateCursor++
    if (!(slot in hooks.state)) {
      hooks.state[slot] = typeof initial === 'function' ? initial() : initial
    }
    return [
      hooks.state[slot],
      (next: unknown) => {
        hooks.setStateCalls.push({ slot, mounted: hooks.mounted })
        hooks.state[slot] = typeof next === 'function' ? next(hooks.state[slot]) : next
      }
    ]
  },
  useRef(initial: unknown) {
    const slot = hooks.refCursor++
    if (!(slot in hooks.refs)) hooks.refs[slot] = { current: initial }
    return hooks.refs[slot]
  },
  useEffect(effect: () => void | (() => void), deps?: unknown[]) {
    const slot = hooks.effectCursor++
    const prev = hooks.effects[slot]
    if (!prev || !deps || !depsEqual(prev.deps, deps)) {
      prev?.cleanup?.()
      hooks.effects[slot] = { deps, cleanup: effect() }
    }
  },
  useMemo: (compute: () => unknown) => compute(),
  useCallback: (callback: unknown) => callback
}))

vi.mock('swr', () => ({
  default: () => ({ data: undefined, error: undefined, mutate: vi.fn() })
}))
vi.mock('@heroui/react', () =>
  Object.fromEntries(
    [
      'Avatar',
      'Button',
      'Card',
      'CardBody',
      'Chip',
      'Dropdown',
      'DropdownItem',
      'DropdownMenu',
      'DropdownSection',
      'DropdownTrigger',
      'Spinner',
      'Switch'
    ].map((name) => [name, name])
  )
)
vi.mock('@dnd-kit/core', () => ({
  DndContext: 'DndContext',
  PointerSensor: 'PointerSensor',
  KeyboardSensor: 'KeyboardSensor',
  closestCenter: vi.fn(),
  useSensor: () => ({}),
  useSensors: () => []
}))
vi.mock('@dnd-kit/sortable', () => ({
  SortableContext: 'SortableContext',
  arrayMove: (items: unknown[]) => items,
  sortableKeyboardCoordinates: vi.fn(),
  verticalListSortingStrategy: vi.fn()
}))
vi.mock('react-virtuoso', () => ({ GroupedVirtuoso: 'GroupedVirtuoso' }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@renderer/utils/ipc', () => ipc)
vi.mock('@renderer/utils/includes', () => import('../utils/includes'))
vi.mock('@renderer/components/base/toast', () => ({ toast: { error: vi.fn() } }))
vi.mock('@renderer/components/base/base-page', () => ({ default: 'BasePage' }))
vi.mock('@renderer/components/base/collapse-input', () => ({ default: 'CollapseInput' }))
vi.mock('@renderer/components/proxies/proxy-item', () => ({ default: 'ProxyItem' }))
vi.mock('@renderer/components/proxies/group-editor-modal', () => ({ default: 'GroupEditorModal' }))
vi.mock('@renderer/components/proxies/sortable-group', () => ({ default: 'SortableGroup' }))
vi.mock('@renderer/components/local/delete-resource-button', () => ({
  default: 'DeleteResourceButton'
}))
vi.mock('@renderer/hooks/use-active-profile', () => ({
  useActiveProfile: () => ({ currentProfileItem: undefined, isLocalActive: false })
}))
vi.mock('@renderer/hooks/use-app-config', () => ({
  useAppConfig: () => ({
    appConfig: { delayTestConcurrency: 4 },
    patchAppConfig: vi.fn()
  })
}))
vi.mock('@renderer/hooks/use-controled-mihomo-config', () => ({
  useControledMihomoConfig: () => ({ controledMihomoConfig: { mode: 'rule' } })
}))
vi.mock('@renderer/hooks/use-groups', () => ({
  useGroups: () => ({
    groups: groupsState.groups,
    mutate: groupsState.mutate,
    showHidden: false,
    setShowHidden: vi.fn()
  })
}))

function elements(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!isValidElement<Record<string, unknown>>(node)) return []
  return [
    node,
    ...elements(node.props.children as ReactNode),
    ...elements(node.props.header as ReactNode)
  ]
}

function makeProxy(
  name: string,
  options: { provider?: string; history?: IMihomoHistory[] } = {}
): IMihomoProxy {
  return {
    alive: true,
    extra: {},
    history: options.history ?? [],
    id: options.provider ? `${options.provider}:${name}` : name,
    name,
    tfo: false,
    type: 'Shadowsocks',
    udp: true,
    uot: false,
    xudp: false,
    mptcp: false,
    smux: false,
    ...(options.provider !== undefined ? { 'provider-name': options.provider } : {})
  }
}

function makeGroup(
  name: string,
  all: (IMihomoProxy | IMihomoGroup)[],
  history: IMihomoHistory[] = []
): IMihomoMixedGroup {
  return {
    alive: true,
    all,
    extra: {},
    hidden: false,
    history,
    icon: '',
    name,
    now: all[0]?.name ?? '',
    tfo: false,
    type: 'Selector',
    udp: true,
    xudp: false
  }
}

function renderProxies(): ReactNode {
  hooks.stateCursor = 0
  hooks.refCursor = 0
  hooks.effectCursor = 0
  const tree = Proxies({})
  if (tree instanceof Promise) throw new Error('Expected synchronous render')
  return tree
}

function unmountProxies(): void {
  hooks.mounted = false
  for (let i = hooks.effects.length - 1; i >= 0; i--) {
    hooks.effects[i]?.cleanup?.()
  }
}

function getGroupDelayHandler(tree: ReactNode, groupIndex: number): () => void {
  const virtuoso = elements(tree).find((el) => el.type === 'GroupedVirtuoso')
  expect(virtuoso).toBeDefined()
  const groupContent = virtuoso?.props.groupContent as (index: number) => ReactNode
  const headerTree = groupContent(groupIndex)
  const delayButton = elements(headerTree).find(
    (el) => el.type === 'Button' && el.props.title === 'proxies.delay.test'
  )
  expect(delayButton).toBeDefined()
  return delayButton?.props.onPress as () => void
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  hooks.state = []
  hooks.refs = []
  hooks.effects = []
  hooks.setStateCalls = []
  hooks.mounted = true
  groupsState.groups = []
  groupsState.mutate.mockImplementation(
    (updater?: (current: IMihomoMixedGroup[] | undefined) => IMihomoMixedGroup[] | undefined) => {
      if (typeof updater === 'function') {
        const next = updater(groupsState.groups)
        if (next) groupsState.groups = next
      }
      return Promise.resolve(groupsState.groups)
    }
  )
  vi.stubGlobal('localStorage', {
    getItem: (key: string) =>
      key === 'proxy_group_expand_state' ? JSON.stringify({ PROXY: true, AUTO: true }) : null,
    setItem: vi.fn()
  })
  vi.stubGlobal('window', {
    matchMedia: () => ({ matches: false }),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn()
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('getProxyKey', () => {
  it('separates built-in proxies, distinct providers, and delimiter collisions', () => {
    expect(getProxyKey(makeProxy('HK-01'))).not.toBe(
      getProxyKey(makeProxy('HK-01', { provider: 'airport-a' }))
    )
    expect(getProxyKey(makeProxy('HK-01', { provider: 'airport-a' }))).not.toBe(
      getProxyKey(makeProxy('HK-01', { provider: 'airport-b' }))
    )
    expect(getProxyKey(makeProxy('a:b', { provider: 'c' }))).not.toBe(
      getProxyKey(makeProxy('a', { provider: 'b:c' }))
    )
    expect(getProxyKey(makeProxy('HK-01', { provider: '' }))).toBe(getProxyKey(makeProxy('HK-01')))
  })
})

describe('applyDelayResults', () => {
  it('syncs updated delay history across groups without cross-provider collisions', () => {
    const shared = makeProxy('HK-01', { provider: 'airport-a' })
    const otherProvider = makeProxy('HK-01', { provider: 'airport-b' })
    const builtIn = makeProxy('HK-01')
    const untouched = makeProxy('US-01')

    const groupA = makeGroup('PROXY', [shared, untouched])
    const groupB = makeGroup('AUTO', [shared])
    const groupC = makeGroup('OTHER', [otherProvider, builtIn])

    const entry: IMihomoHistory = { time: '2026-12-19T10:00:00.000Z', delay: 88 }
    const results = new Map([[getProxyKey(shared), [entry]]])

    const next = applyDelayResults([groupA, groupB, groupC], results)
    expect(next).toBeDefined()
    expect(next?.[0].all[0].history).toEqual([entry])
    expect(next?.[1].all[0].history).toEqual([entry])
    // New history references trigger ProxyItem React.memo re-render.
    expect(next?.[0].all[0].history).not.toBe(shared.history)
    expect(next?.[1].all[0].history).not.toBe(shared.history)
    // Unrelated proxies and groups keep identical references.
    expect(next?.[0].all[1]).toBe(untouched)
    expect(next?.[2]).toBe(groupC)
  })

  it('syncs nested groups inside parent groups and on the top-level group itself', () => {
    const leaf = makeProxy('HK-01')
    const nestedGroupRef: IMihomoGroup = {
      alive: true,
      all: ['HK-01'],
      extra: {},
      hidden: false,
      history: [],
      icon: '',
      name: 'SUB',
      now: 'HK-01',
      tfo: false,
      type: 'URLTest',
      udp: true,
      xudp: false
    }
    const topLevelSub = makeGroup('SUB', [leaf], [])
    const groupA = makeGroup('PROXY', [nestedGroupRef])
    const groupB = makeGroup('STREAM', [nestedGroupRef])

    const entry: IMihomoHistory = { time: '2026-12-19T10:00:01.000Z', delay: 64 }
    const results = new Map([[getProxyKey(nestedGroupRef), [entry]]])

    const next = applyDelayResults([topLevelSub, groupA, groupB], results)
    expect(next?.[0].history).toEqual([entry])
    expect(next?.[0].all[0]).toBe(leaf)
    expect(next?.[1].all[0].history).toEqual([entry])
    expect(next?.[2].all[0].history).toEqual([entry])
  })

  it('keeps all entries and keeps the newest timestamp last even when out of order', () => {
    const proxy = makeProxy('HK-01', {
      history: [{ time: '2026-12-19T18:00:05.000+08:00', delay: 55 }] // 10:00:05Z
    })
    const group = makeGroup('PROXY', [proxy])

    const older: IMihomoHistory = { time: '2026-12-19T10:00:02.000Z', delay: 120 }
    const newest: IMihomoHistory = { time: '2026-12-19T10:00:09.000Z', delay: 42 }
    const results = new Map([[getProxyKey(proxy), [newest, older]]])

    const next = applyDelayResults([group], results)
    expect(next?.[0].all[0].history).toEqual([
      older,
      { time: '2026-12-19T18:00:05.000+08:00', delay: 55 },
      newest
    ])
  })

  it('does not crash when runtime history is missing', () => {
    const proxy = { ...makeProxy('HK-01'), history: undefined as unknown as IMihomoHistory[] }
    const group = makeGroup('PROXY', [proxy])
    const entry: IMihomoHistory = { time: '2026-12-19T10:00:00.000Z', delay: 99 }

    const next = applyDelayResults([group], new Map([[getProxyKey(proxy), [entry]]]))
    expect(next?.[0].all[0].history).toEqual([entry])
  })
})

describe('Proxies group delay sync', () => {
  it('syncs tested proxy delays to other groups containing the same proxy', async () => {
    const sharedA = makeProxy('HK-01', { provider: 'airport-a' })
    const sharedB = makeProxy('HK-01', { provider: 'airport-a' })
    const otherProvider = makeProxy('HK-01', { provider: 'airport-b' })
    groupsState.groups = [
      makeGroup('PROXY', [sharedA]),
      makeGroup('AUTO', [sharedB, otherProvider])
    ]
    ipc.mihomoProxyDelay.mockResolvedValue({ delay: 73 })

    const tree = renderProxies()
    getGroupDelayHandler(tree, 0)()
    await vi.runAllTimersAsync()

    expect(groupsState.mutate).toHaveBeenCalledWith(expect.any(Function), { revalidate: false })
    expect(groupsState.groups[0].all[0].history.at(-1)?.delay).toBe(73)
    expect(groupsState.groups[1].all[0].history.at(-1)?.delay).toBe(73)
    expect(groupsState.groups[1].all[1].history).toEqual([])
  })

  it('flushes pending results on unmount without calling setState after unmount', async () => {
    const sharedA = makeProxy('HK-01')
    const sharedB = makeProxy('HK-01')
    const slow = makeProxy('JP-01')
    groupsState.groups = [makeGroup('PROXY', [sharedA, slow]), makeGroup('AUTO', [sharedB])]

    let resolveSlow!: (value: IMihomoDelay) => void
    ipc.mihomoProxyDelay.mockImplementation((name: string) => {
      if (name === 'HK-01') return Promise.resolve({ delay: 51 })
      return new Promise<IMihomoDelay>((resolve) => {
        resolveSlow = resolve
      })
    })

    const tree = renderProxies()
    getGroupDelayHandler(tree, 0)()
    await flushMicrotasks()

    hooks.setStateCalls = []
    unmountProxies()

    expect(groupsState.groups[0].all[0].history.at(-1)?.delay).toBe(51)
    expect(groupsState.groups[1].all[0].history.at(-1)?.delay).toBe(51)
    expect(hooks.setStateCalls.some((call) => !call.mounted)).toBe(false)

    resolveSlow({ delay: 112 })
    await vi.runAllTimersAsync()

    expect(groupsState.groups[0].all[1].history.at(-1)?.delay).toBe(112)
    expect(hooks.setStateCalls.some((call) => !call.mounted)).toBe(false)
  })

  it('keeps the newest delay across overlapping group tests for the same proxy', async () => {
    const hkA = makeProxy('HK-01')
    const hkB = makeProxy('HK-01')
    groupsState.groups = [makeGroup('PROXY', [hkA]), makeGroup('AUTO', [hkB])]

    const resolvers: Array<(value: IMihomoDelay) => void> = []
    ipc.mihomoProxyDelay.mockImplementation(
      () =>
        new Promise<IMihomoDelay>((resolve) => {
          resolvers.push(resolve)
        })
    )

    const tree = renderProxies()
    getGroupDelayHandler(tree, 0)()
    getGroupDelayHandler(tree, 1)()
    await flushMicrotasks()

    expect(resolvers).toHaveLength(2)
    vi.setSystemTime(new Date('2026-12-19T10:00:01.000Z'))
    resolvers[0]({ delay: 140 })
    await flushMicrotasks()

    vi.setSystemTime(new Date('2026-12-19T10:00:02.000Z'))
    resolvers[1]({ delay: 62 })
    await vi.runAllTimersAsync()

    expect(groupsState.groups[0].all[0].history).toEqual([
      { time: '2026-12-19T10:00:01.000Z', delay: 140 },
      { time: '2026-12-19T10:00:02.000Z', delay: 62 }
    ])
    expect(groupsState.groups[1].all[0].history).toEqual([
      { time: '2026-12-19T10:00:01.000Z', delay: 140 },
      { time: '2026-12-19T10:00:02.000Z', delay: 62 }
    ])
  })

  it('optimistically updates selected proxy immediately and revalidates after switching', async () => {
    const hk = makeProxy('HK-01')
    const jp = makeProxy('JP-01')
    groupsState.groups = [makeGroup('PROXY', [hk, jp])]

    let resolveSwitch!: () => void
    ipc.mihomoChangeProxy.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveSwitch = resolve
        })
    )

    renderProxies()
    const tree = renderProxies()
    const virtuoso = elements(tree).find((el) => el.type === 'GroupedVirtuoso')
    const itemContent = virtuoso?.props.itemContent as (
      index: number,
      groupIndex: number
    ) => ReactNode
    const proxyItems = elements(itemContent(0, 0)).filter((el) => el.type === 'ProxyItem')
    expect(proxyItems).toHaveLength(2)

    const onSelect = proxyItems[1].props.onSelect as (group: string, proxy: string) => Promise<void>
    const switchPromise = onSelect('PROXY', 'JP-01')

    // Optimistic update happens immediately before IPC resolves
    expect(groupsState.groups[0].now).toBe('JP-01')
    expect(ipc.mihomoChangeProxy).toHaveBeenCalledWith('PROXY', 'JP-01')

    resolveSwitch()
    await switchPromise
    expect(groupsState.mutate).toHaveBeenLastCalledWith()
  })

  it('revalidates and reports error if mihomoChangeProxy fails', async () => {
    const hk = makeProxy('HK-01')
    const jp = makeProxy('JP-01')
    groupsState.groups = [makeGroup('PROXY', [hk, jp])]
    ipc.mihomoChangeProxy.mockRejectedValueOnce(new Error('switch failed'))

    renderProxies()
    const tree = renderProxies()
    const virtuoso = elements(tree).find((el) => el.type === 'GroupedVirtuoso')
    const itemContent = virtuoso?.props.itemContent as (
      index: number,
      groupIndex: number
    ) => ReactNode
    const proxyItems = elements(itemContent(0, 0)).filter((el) => el.type === 'ProxyItem')
    const onSelect = proxyItems[1].props.onSelect as (group: string, proxy: string) => Promise<void>

    await onSelect('PROXY', 'JP-01')
    expect(groupsState.mutate).toHaveBeenLastCalledWith()
  })

  it('rechecks round-1 failures before recording 0 and persists recovered delay only', async () => {
    const okNode = makeProxy('HK-01')
    const recoveredByReject = makeProxy('JP-01')
    const recoveredByZero = makeProxy('SG-01')
    groupsState.groups = [makeGroup('PROXY', [okNode, recoveredByReject, recoveredByZero])]

    const calls = new Map<string, number>()
    ipc.mihomoProxyDelay.mockImplementation((name: string) => {
      const count = (calls.get(name) ?? 0) + 1
      calls.set(name, count)
      if (name === 'HK-01') return Promise.resolve({ delay: 80 })
      if (name === 'JP-01') {
        return count === 1 ? Promise.reject(new Error('timeout')) : Promise.resolve({ delay: 420 })
      }
      return count === 1 ? Promise.resolve({ delay: 0 }) : Promise.resolve({ delay: 650 })
    })

    const tree = renderProxies()
    getGroupDelayHandler(tree, 0)()
    await vi.runAllTimersAsync()

    expect(calls.get('HK-01')).toBe(1)
    expect(calls.get('JP-01')).toBe(2)
    expect(calls.get('SG-01')).toBe(2)
    expect(groupsState.groups[0].all[0].history.map((h) => h.delay)).toEqual([80])
    expect(groupsState.groups[0].all[1].history.map((h) => h.delay)).toEqual([420])
    expect(groupsState.groups[0].all[2].history.map((h) => h.delay)).toEqual([650])
  })

  it('records 0 only after round-2 failure and caps round-2 concurrency at min(2, concurrency)', async () => {
    const nodes = [makeProxy('N1'), makeProxy('N2'), makeProxy('N3'), makeProxy('N4')]
    groupsState.groups = [makeGroup('PROXY', nodes)]

    const attempts = new Map<string, number>()
    const round2Resolvers: Array<() => void> = []
    let round2Running = 0
    let round2Peak = 0

    ipc.mihomoProxyDelay.mockImplementation((name: string) => {
      const count = (attempts.get(name) ?? 0) + 1
      attempts.set(name, count)
      if (count === 1) return Promise.reject(new Error('round1 fail'))
      round2Running++
      round2Peak = Math.max(round2Peak, round2Running)
      return new Promise<IMihomoDelay>((_, reject) => {
        round2Resolvers.push(() => {
          round2Running--
          reject(new Error('round2 fail'))
        })
      })
    })

    const drainMicrotasks = async (): Promise<void> => {
      for (let i = 0; i < 6; i++) {
        await flushMicrotasks()
      }
    }

    const tree = renderProxies()
    getGroupDelayHandler(tree, 0)()
    await drainMicrotasks()

    // While round 2 is still in flight, none of the nodes should be marked 0 yet.
    expect(nodes.every((n) => n.history.length === 0)).toBe(true)
    expect(round2Peak).toBe(2)
    expect(round2Resolvers).toHaveLength(2)

    round2Resolvers.shift()?.()
    await drainMicrotasks()
    round2Resolvers.shift()?.()
    await drainMicrotasks()
    expect(round2Peak).toBe(2)
    expect(round2Resolvers).toHaveLength(2)

    round2Resolvers.shift()?.()
    round2Resolvers.shift()?.()
    await vi.runAllTimersAsync()

    expect(round2Peak).toBe(2)
    expect(groupsState.groups[0].all.map((p) => p.history.map((h) => h.delay))).toEqual([
      [0],
      [0],
      [0],
      [0]
    ])
  })
})
