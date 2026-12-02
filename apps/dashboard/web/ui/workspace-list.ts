import { useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import { call, useRead } from './api'
import { useActivePolling } from './use-active-polling'

const result = z.object({
  items: z.array(
    z.object({ id: z.uuid(), name: z.string(), canProvision: z.boolean() }),
  ),
  hasMore: z.boolean(),
  nextCursor: z.string().optional(),
  consistency: z.literal('LIVE'),
})
type Page = z.infer<typeof result>

export function useWorkspaceList(actor: string) {
  const first = useRead(() => call('workspaces', result), actor)
  const [extra, setExtra] = useState<{ first: Page; page: Page }>()
  const [failure, setFailure] = useState<{ first: Page; message: string }>()
  const [loading, setLoading] = useState(false)
  const [extraSuccessAt, setExtraSuccessAt] = useState<string>()
  useActivePolling(first.refreshMetadata, actor + '/workspace-list', Boolean(first.error), !loading)
  const request = useRef(0)
  useEffect(() => {
    setLoading(false)
    return () => {
      request.current++
    }
  }, [actor, first.data])
  const data =
    first.data && extra?.first === first.data ? extra.page : first.data
  async function more() {
    const origin = first.data
    if (loading || !origin || !data?.nextCursor) return
    const ticket = ++request.current
    setLoading(true)
    try {
      const next = await call(
        'workspaces?cursor=' + encodeURIComponent(data.nextCursor),
        result,
      )
      if (ticket !== request.current) return
      setExtra({
        first: origin,
        page: {
          ...next,
          items: [
            ...new Map(
              [...data.items, ...next.items].map((w) => [w.id, w]),
            ).values(),
          ],
        },
      })
      setFailure(undefined)
      setExtraSuccessAt(new Date().toISOString())
    } catch (e) {
      if (ticket === request.current)
        setFailure({
          first: origin,
          message: e instanceof Error ? e.message : 'Ошибка чтения',
        })
    } finally {
      if (ticket === request.current) setLoading(false)
    }
  }
  return {
    data,
    more,
    loading,
    refresh: first.refresh,
    lastSuccessAt: extra?.first === first.data ? (extraSuccessAt ?? first.lastSuccessAt) : first.lastSuccessAt,
    stale: first.stale || Boolean(failure && failure.first === first.data),
    error:
      first.error ??
      (failure && failure.first === first.data ? failure.message : undefined),
  }
}
