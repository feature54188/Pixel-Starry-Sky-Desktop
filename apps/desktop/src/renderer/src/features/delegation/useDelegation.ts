import { useEffect, useMemo, useState } from 'react'
import { useI18n } from '@/i18n/I18nProvider'
import { delegationMessages } from '../../../../shared/i18n/delegationMessages'
import type { DelegationBridge } from '../../../../shared/types/delegation'

export function useDelegationText() {
  const { locale } = useI18n()
  return (key: keyof typeof delegationMessages) => delegationMessages[key][locale === 'en-US' ? 'en' : 'zh']
}

export function delegationBridge(): DelegationBridge | undefined {
  const host = globalThis.window?.pixelsky as { delegation?: DelegationBridge } | undefined
  const bridge = host?.delegation
  if (bridge && typeof bridge.onChange === 'function') return bridge
}

interface ReadState<Value> {
  value?: Value
  failed: boolean
  loading: boolean
}

export function createDelegationFeed<Value>(
  bridge: DelegationBridge,
  read: (bridge: DelegationBridge) => Promise<Value>,
  publish: (state: ReadState<Value>) => void,
  watch = true,
) {
  let active = false
  let generation = 0
  let state: ReadState<Value> = { failed: false, loading: true }

  async function refresh() {
    if (!active) return
    const request = ++generation
    publish({ ...state, loading: true })
    try {
      const value = await read(bridge)
      if (request !== generation) return
      state = { value, failed: false, loading: false }
    } catch {
      if (request !== generation) return
      state = { ...state, failed: true, loading: false }
    }
    publish(state)
  }

  function connect() {
    active = true
    const unsubscribe = watch ? bridge.onChange(refresh) : undefined
    void refresh()
    return () => {
      active = false
      generation++
      unsubscribe?.()
    }
  }

  async function write(action: () => Promise<unknown>) {
    await action()
    await refresh()
  }

  return { connect, refresh, write }
}

export function useDelegationData<Value>(
  bridge: DelegationBridge,
  read: (bridge: DelegationBridge) => Promise<Value>,
  watch = true,
) {
  const [state, setState] = useState<ReadState<Value>>({ failed: false, loading: true })
  const feed = useMemo(() => createDelegationFeed(bridge, read, setState, watch), [bridge, read, watch])
  useEffect(() => feed.connect(), [feed])
  return { ...state, refresh: feed.refresh, write: feed.write }
}
