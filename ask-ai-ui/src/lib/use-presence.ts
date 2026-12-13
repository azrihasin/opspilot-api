import { useEffect, useState, type AnimationEvent } from 'react';

const prefersReducedMotion = () =>
  typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/**
 * Minimal version of Radix `Presence`, which shadcn/ui components rely on:
 * keeps an element mounted with `data-state="closed"` until its tw-animate-css
 * exit animation (`animate-out`) finishes, then unmounts it.
 *
 * `skipEnter` is true when the element was already present on first render
 * and `restored` says it came back from sessionStorage after a page load, so
 * it doesn't replay its entrance animation on every dashboard refresh.
 */
export function usePresence(present: boolean, restored = true, exitMs = 200) {
  const [mounted, setMounted] = useState(present);
  const [skipEnter, setSkipEnter] = useState(present && restored);

  useEffect(() => {
    if (present) {
      setMounted(true);
      return;
    }
    setSkipEnter(false);
    if (prefersReducedMotion()) {
      setMounted(false);
      return;
    }
    // Fallback in case animationend never fires (e.g. element hidden).
    const t = window.setTimeout(() => setMounted(false), exitMs + 100);
    return () => window.clearTimeout(t);
  }, [present, exitMs]);

  const onAnimationEnd = (e: AnimationEvent<HTMLElement>) => {
    if (!present && e.target === e.currentTarget) setMounted(false);
  };

  return {
    mounted: present || mounted,
    state: (present ? 'open' : 'closed') as 'open' | 'closed',
    skipEnter: present && skipEnter,
    onAnimationEnd,
  };
}
