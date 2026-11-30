import { useCallback, useRef, useState, type ComponentType } from 'react'

/*
 * Code-split an interactive component until someone reaches for it: `preload` on hover or focus,
 * `open` on click. Until then the caller renders a lookalike trigger. Keeps Radix overlays out of
 * first-load JS (plan §6).
 */
export function useLazyComponent<P>(load: () => Promise<{ default: ComponentType<P> }>) {
  const [Component, setComponent] = useState<ComponentType<P> | null>(null)
  const [openOnMount, setOpenOnMount] = useState(false)
  const pending = useRef<Promise<void> | null>(null)
  const focusedRef = useRef<HTMLElement | null>(null)

  /**
   * Pass the focused lookalike (`onFocus={(e) => preload(e.currentTarget)}`): swapping it for the real
   * trigger destroys the element that has keyboard focus, so focus falls to <body>, the focus ring
   * disappears and the next Enter does nothing. Put focus back on the new button with the same name.
   * The latest focused lookalike wins, so a hover that started the load doesn't lose a later Tab.
   */
  const preload = useCallback(
    (focused?: HTMLElement) => {
      if (focused) focusedRef.current = focused
      pending.current ??= load().then((mod) => {
        setComponent(() => mod.default)
        const lookalike = focusedRef.current
        if (lookalike && document.activeElement === lookalike) refocus(lookalike)
      })
      return pending.current
    },
    [load],
  )

  const open = useCallback(() => {
    setOpenOnMount(true)
    void preload()
  }, [preload])

  return { Component, openOnMount, preload, open }
}

/**
 * Once React has removed the lookalike, focus the button that replaced it (the one with the same name), unless
 * focus has moved on in the meantime. The swap can land several frames after the chunk resolves (a cold dev
 * server, a slow phone), so this waits for the lookalike to leave the document instead of a fixed few frames.
 */
function refocus(lookalike: HTMLElement) {
  const label = lookalike.getAttribute('aria-label')
  if (!label) return
  const deadline = performance.now() + 5000
  const attempt = () =>
    requestAnimationFrame(() => {
      if (lookalike.isConnected) {
        if (document.activeElement !== lookalike) return // focus moved on while we waited
        if (performance.now() < deadline) attempt()
        return
      }
      if (document.activeElement && document.activeElement !== document.body) return
      document.querySelector<HTMLElement>(`button[aria-label="${CSS.escape(label)}"]`)?.focus()
    })
  attempt()
}
