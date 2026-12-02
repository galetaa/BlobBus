import { useEffect, useId, useRef } from 'react'
import { useRouter } from 'next/router'

const guards = new Map<string, { current: boolean }>()
const warning = 'В политике есть несохранённые изменения. Уйти и потерять эти правки?'
const cancelled = Object.assign(new Error('POLICY_NAVIGATION_CANCELLED'), { cancelled: true })
const historyIndex = '__bbNavigationIndex'

export function confirmPendingChanges() {
  if (![...guards.values()].some(g => g.current)) return true
  if (!window.confirm(warning)) return false
  for (const guard of guards.values()) guard.current = false
  return true
}

export function useUnsavedChanges(dirty: boolean) {
  const id = useId(), value = useRef(dirty)
  value.current = dirty
  useEffect(() => {
    guards.set(id, value)
    return () => { guards.delete(id) }
  }, [id])
  return { committed: () => { value.current = false } }
}

// Mounted once by _app. Tag same-document history entries so a rejected Back
// or Forward can return to the original entry without overwriting its URL.
// Next's own history state and navigation options are preserved unchanged.
export function NavigationProtection() {
  const router = useRouter()
  useEffect(() => {
    const push = window.history.pushState, replace = window.history.replaceState
    let position = Number.isSafeInteger(window.history.state?.[historyIndex])
      ? Number(window.history.state[historyIndex]) : 0
    let restoring = false
    replace.call(window.history, { ...window.history.state, [historyIndex]: position }, '')
    const wrapPush: History['pushState'] = (data, unused, url) => {
      position++
      push.call(window.history, { ...data, [historyIndex]: position }, unused, url)
    }
    const wrapReplace: History['replaceState'] = (data, unused, url) => {
      replace.call(window.history, { ...data, [historyIndex]: position }, unused, url)
    }
    window.history.pushState = wrapPush
    window.history.replaceState = wrapReplace
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (![...guards.values()].some(g => g.current)) return
      event.preventDefault()
      event.returnValue = ''
    }
    const click = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
      const anchor = (event.target as Element | null)?.closest('a[href]')
      if (!(anchor instanceof HTMLAnchorElement) || anchor.download || (anchor.target && anchor.target !== '_self')) return
      const destination = new URL(anchor.href, window.location.href)
      if (destination.origin === location.origin && destination.pathname === location.pathname && destination.search === location.search) return
      if (!confirmPendingChanges()) {
        event.preventDefault()
        event.stopImmediatePropagation()
      }
    }
    const start = (url: string) => {
      if (confirmPendingChanges()) return
      router.events.emit('routeChangeError', cancelled, url, { shallow: false })
      throw cancelled
    }
    const rejection = (event: PromiseRejectionEvent) => {
      // Next Link ignores its navigation promise. Suppress only our deliberate
      // cancellation, never an unrelated application failure.
      if (event.reason === cancelled) event.preventDefault()
    }
    router.beforePopState(() => {
      if (restoring) { restoring = false; return false }
      if (confirmPendingChanges()) return true
      const target = window.history.state?.[historyIndex]
      if (Number.isSafeInteger(target) && target !== position) {
        restoring = true
        window.history.go(position - Number(target))
      } else replace.call(window.history, { ...window.history.state, [historyIndex]: position }, '', router.asPath)
      return false
    })
    const pop = () => {
      if (!restoring && Number.isSafeInteger(window.history.state?.[historyIndex]))
        position = Number(window.history.state[historyIndex])
    }
    document.addEventListener('click', click, true)
    window.addEventListener('beforeunload', beforeUnload)
    window.addEventListener('unhandledrejection', rejection)
    window.addEventListener('popstate', pop)
    router.events.on('routeChangeStart', start)
    return () => {
      if (window.history.pushState === wrapPush) window.history.pushState = push
      if (window.history.replaceState === wrapReplace) window.history.replaceState = replace
      document.removeEventListener('click', click, true)
      window.removeEventListener('beforeunload', beforeUnload)
      window.removeEventListener('unhandledrejection', rejection)
      window.removeEventListener('popstate', pop)
      router.events.off('routeChangeStart', start)
      router.beforePopState(() => true)
    }
  }, [router.events])
  return null
}
