import type { ReactElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import ProxyItem, { getDelayDisplayStyle } from './proxy-item'

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useState: (initial: unknown) => [initial, vi.fn()],
  useMemo: (compute: () => unknown) => compute(),
  useCallback: (callback: unknown) => callback
}))

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@renderer/utils/ipc', () => ({ mihomoUnfixedProxy: vi.fn() }))
vi.mock('@heroui/react', () => ({
  Button: 'Button',
  Card: 'Card',
  CardBody: 'CardBody'
}))

const proxy: IMihomoProxy = {
  alive: true,
  extra: {},
  history: [{ time: '2026-12-29T00:00:00Z', delay: 45 }],
  id: 'HK-01',
  name: 'HK-01',
  tfo: false,
  type: 'Shadowsocks',
  udp: true,
  uot: false,
  xudp: false,
  mptcp: false,
  smux: false
}

const group: IMihomoMixedGroup = {
  alive: true,
  all: [proxy],
  extra: {},
  hidden: false,
  history: [],
  icon: '',
  name: 'PROXY',
  now: 'HK-01',
  tfo: false,
  type: 'Selector',
  udp: true,
  xudp: false
}

function renderProxyItem(onSelect = vi.fn()): ReactElement<Record<string, unknown>> {
  const render = (ProxyItem as unknown as { type: (props: unknown) => ReactElement }).type
  return render({
    mutateProxies: vi.fn(),
    onProxyDelay: vi.fn(),
    proxyDisplayMode: 'simple',
    proxy,
    group,
    onSelect,
    selected: false
  }) as ReactElement<Record<string, unknown>>
}

describe('ProxyItem click handling', () => {
  it('binds onClick and onKeyDown to a native div wrapper rather than HeroUI Card', () => {
    const onSelect = vi.fn()
    const tree = renderProxyItem(onSelect)

    expect(tree.type).toBe('div')
    expect(tree.props.role).toBe('button')
    expect(tree.props.tabIndex).toBe(0)
    expect(typeof tree.props.onClick).toBe('function')
    expect(typeof tree.props.onKeyDown).toBe('function')

    const card = tree.props.children as ReactElement<Record<string, unknown>>
    expect(card.type).toBe('Card')
    expect(card.props.onClick).toBeUndefined()
    expect(card.props.isPressable).toBeUndefined()
  })

  it('calls onSelect when clicking the card body and ignores clicks inside inner buttons', () => {
    const onSelect = vi.fn()
    const tree = renderProxyItem(onSelect)
    const onClick = tree.props.onClick as (e: {
      target: { closest: (selector: string) => unknown }
    }) => void

    onClick({ target: { closest: () => null } })
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect).toHaveBeenCalledWith('PROXY', 'HK-01')

    onClick({ target: { closest: (selector: string) => (selector === 'button' ? {} : null) } })
    expect(onSelect).toHaveBeenCalledTimes(1)
  })

  it('calls onSelect on Enter or Space when wrapper has focus', () => {
    const onSelect = vi.fn()
    const tree = renderProxyItem(onSelect)
    const onKeyDown = tree.props.onKeyDown as (e: {
      key: string
      target: object
      currentTarget: object
      preventDefault: () => void
    }) => void

    const wrapper = {}
    const preventDefault = vi.fn()
    onKeyDown({ key: 'Enter', target: wrapper, currentTarget: wrapper, preventDefault })
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(onSelect).toHaveBeenCalledWith('PROXY', 'HK-01')

    onKeyDown({ key: ' ', target: {}, currentTarget: wrapper, preventDefault })
    expect(onSelect).toHaveBeenCalledTimes(1)
  })
})

describe('getDelayDisplayStyle', () => {
  it('maps connectivity-first delay thresholds to expected colors and classes', () => {
    expect(getDelayDisplayStyle(-1)).toEqual({ color: 'primary', className: '' })
    expect(getDelayDisplayStyle(0)).toEqual({ color: 'danger', className: '' })
    expect(getDelayDisplayStyle(999)).toEqual({ color: 'success', className: '' })
    expect(getDelayDisplayStyle(1000)).toEqual({ color: 'warning', className: '' })
    expect(getDelayDisplayStyle(2500)).toEqual({ color: 'warning', className: '' })
    expect(getDelayDisplayStyle(2501)).toEqual({
      color: 'warning',
      className: 'text-orange-500 dark:text-orange-400'
    })
  })
})
