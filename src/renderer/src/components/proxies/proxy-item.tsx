import { Button, Card, CardBody } from '@heroui/react'
import { mihomoUnfixedProxy } from '@renderer/utils/ipc'
import React, { useMemo, useState, useCallback } from 'react'
import { FaMapPin } from 'react-icons/fa6'
import { useTranslation } from 'react-i18next'
import { KeyedMutator } from 'swr'

interface Props {
  mutateProxies: KeyedMutator<IMihomoMixedGroup[]>
  onProxyDelay: (proxy: IMihomoProxy | IMihomoGroup, url?: string) => Promise<IMihomoDelay>
  proxyDisplayMode: 'simple' | 'full'
  proxy: IMihomoProxy | IMihomoGroup
  group: IMihomoMixedGroup
  onSelect: (group: string, proxy: string) => void
  selected: boolean
  isGroupTesting?: boolean
}

function delayColor(delay: number): 'primary' | 'success' | 'warning' | 'danger' {
  if (delay === -1) return 'primary'
  if (delay === 0) return 'danger'
  if (delay < 500) return 'success'
  return 'warning'
}

const ProxyItemBase: React.FC<Props> = (props) => {
  const { t } = useTranslation()
  const {
    mutateProxies,
    proxyDisplayMode,
    group,
    proxy,
    selected,
    onSelect,
    onProxyDelay,
    isGroupTesting = false
  } = props

  const delay = useMemo(() => {
    if (proxy.history.length > 0) {
      return proxy.history[proxy.history.length - 1].delay
    }
    return -1
  }, [proxy.history])

  const [loading, setLoading] = useState(false)

  const isLoading = loading || isGroupTesting

  const delayText = useMemo(() => {
    if (delay === -1) return t('proxies.delay.test')
    if (delay === 0) return t('proxies.delay.timeout')
    return delay.toString()
  }, [delay, t])

  const onDelay = useCallback((): void => {
    setLoading(true)
    onProxyDelay(proxy, group.testUrl).finally(() => {
      mutateProxies()
      setLoading(false)
    })
  }, [proxy, group.testUrl, onProxyDelay, mutateProxies])

  const fixed = useMemo(() => group.fixed && group.fixed === proxy.name, [group.fixed, proxy.name])

  const handleCardClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>): void => {
      if ((e.target as Element | null)?.closest?.('button')) return
      onSelect(group.name, proxy.name)
    },
    [group.name, proxy.name, onSelect]
  )

  const handleCardKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>): void => {
      if (e.target !== e.currentTarget) return
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        onSelect(group.name, proxy.name)
      }
    },
    [group.name, proxy.name, onSelect]
  )

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={handleCardClick}
      onKeyDown={handleCardKeyDown}
      className="w-full h-full cursor-pointer select-none rounded-small outline-none focus-visible:ring-2 focus-visible:ring-primary"
    >
      <Card
        as="div"
        fullWidth
        shadow="sm"
        className={`h-full transition-colors ${
          fixed
            ? 'bg-secondary/30 border-r-2 border-r-secondary border-l-2 border-l-secondary'
            : selected
              ? 'bg-primary/30 border-r-2 border-r-primary border-l-2 border-l-primary'
              : 'bg-content2 hover:bg-content3/60'
        }`}
        radius="sm"
      >
        <CardBody className="p-1">
          {proxyDisplayMode === 'full' ? (
            <div className="flex flex-col gap-1">
              <div className="flex justify-between items-center pl-1">
                <div className="text-ellipsis overflow-hidden whitespace-nowrap">
                  <div className="flag-emoji inline" title={proxy.name}>
                    {proxy.name}
                  </div>
                </div>
                {fixed && (
                  <Button
                    isIconOnly
                    title={t('proxies.unpin')}
                    color="danger"
                    onPress={async () => {
                      await mihomoUnfixedProxy(group.name)
                      mutateProxies()
                    }}
                    variant="light"
                    className="h-5 p-0 text-sm"
                  >
                    <FaMapPin className="text-md le" />
                  </Button>
                )}
              </div>
              <div className="flex justify-between items-center pl-1">
                <div className="flex gap-1 items-center">
                  <div className="text-foreground-400 text-xs bg-default-100 px-1 rounded-md">
                    {proxy.type}
                  </div>
                  {['tfo', 'udp', 'xudp', 'mptcp', 'smux'].map(
                    (protocol) =>
                      proxy[protocol as keyof IMihomoProxy] && (
                        <div
                          key={protocol}
                          className="text-foreground-400 text-xs bg-default-100 px-1 rounded-md"
                        >
                          {protocol}
                        </div>
                      )
                  )}
                </div>
                <Button
                  isIconOnly
                  title={proxy.type}
                  isLoading={isLoading}
                  color={delayColor(delay)}
                  onPress={onDelay}
                  variant="light"
                  className="h-full text-sm ml-auto -mt-0.5 px-2 relative w-min whitespace-nowrap"
                >
                  <div className="w-full h-full flex items-center justify-end">{delayText}</div>
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex justify-between items-center pl-1">
              <div className="text-ellipsis overflow-hidden whitespace-nowrap">
                <div className="flag-emoji inline" title={proxy.name}>
                  {proxy.name}
                </div>
              </div>
              <div className="flex justify-end">
                {fixed && (
                  <Button
                    isIconOnly
                    title={t('proxies.unpin')}
                    color="danger"
                    onPress={async () => {
                      await mihomoUnfixedProxy(group.name)
                      mutateProxies()
                    }}
                    variant="light"
                    className="h-5 p-0 text-sm"
                  >
                    <FaMapPin className="text-md le" />
                  </Button>
                )}
                <Button
                  isIconOnly
                  title={proxy.type}
                  isLoading={isLoading}
                  color={delayColor(delay)}
                  onPress={onDelay}
                  variant="light"
                  className="h-full text-sm px-2 relative w-min whitespace-nowrap"
                >
                  <div className="w-full h-full flex items-center justify-end">{delayText}</div>
                </Button>
              </div>
            </div>
          )}
        </CardBody>
      </Card>
    </div>
  )
}

const ProxyItem = React.memo(ProxyItemBase, (prevProps, nextProps) => {
  // 必要时重新渲染
  return (
    prevProps.proxy.name === nextProps.proxy.name &&
    prevProps.proxy.type === nextProps.proxy.type &&
    prevProps.proxy.history === nextProps.proxy.history &&
    prevProps.selected === nextProps.selected &&
    prevProps.proxyDisplayMode === nextProps.proxyDisplayMode &&
    prevProps.group.name === nextProps.group.name &&
    prevProps.group.fixed === nextProps.group.fixed &&
    prevProps.group.testUrl === nextProps.group.testUrl &&
    prevProps.isGroupTesting === nextProps.isGroupTesting &&
    prevProps.onSelect === nextProps.onSelect &&
    prevProps.onProxyDelay === nextProps.onProxyDelay &&
    prevProps.mutateProxies === nextProps.mutateProxies
  )
})

ProxyItem.displayName = 'ProxyItem'

export default ProxyItem
