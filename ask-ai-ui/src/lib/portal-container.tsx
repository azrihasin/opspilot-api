import { createContext, useContext } from 'react';

/**
 * Radix portals default to document.body, which is outside our Shadow DOM
 * (so the styles would not apply). Every shadcn portal in components/ui
 * reads this context and renders into the shadow root's container instead.
 */
const PortalContainerContext = createContext<HTMLElement | null>(null);

export const PortalContainerProvider = PortalContainerContext.Provider;

export function usePortalContainer(): HTMLElement | undefined {
  return useContext(PortalContainerContext) ?? undefined;
}
