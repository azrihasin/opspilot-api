/**
 * Ask AI island for the OpsPilot dashboard.
 *
 * - Replaces each server-rendered <button class="js-ask-ai"> with a shadcn
 *   Button rendered inside its own Shadow DOM, so Tailwind/shadcn styles never
 *   touch the dashboard and the dashboard's global CSS never touches them.
 * - Mounts one Ask AI floating chat widget (like Ask Pulse) in a body-level
 *   shadow root, which is also the portal target for every popup.
 * - If this bundle is missing, the plain server-rendered button keeps working.
 */
import { StrictMode, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { TooltipProvider } from '@/components/ui/tooltip';
import { PortalContainerProvider } from '@/lib/portal-container';
import { AskAiButton } from './AskAiButton';
import { AskAiWidget } from './AskAiWidget';
import { openAskAi } from './store';
import css from './index.css?inline';

declare global {
  interface Window {
    __opspilotAskAi?: boolean;
  }
}

/**
 * Browsers ignore @property (Tailwind's --tw-* registrations) and @font-face
 * (Geist) inside shadow roots. Both are document-wide registrations that style
 * nothing by themselves, so hoist only those rules to the page.
 */
const PROPERTY_RULE = /@(?:property\s+--[\w-]+|font-face)\s*\{[^}]*\}/g;

function installStyles(): CSSStyleSheet {
  const propertyRules = css.match(PROPERTY_RULE) ?? [];
  if (propertyRules.length && !document.getElementById('opspilot-ask-ai-properties')) {
    const style = document.createElement('style');
    style.id = 'opspilot-ask-ai-properties';
    style.textContent = propertyRules.join('\n');
    document.head.appendChild(style);
  }
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css.replace(PROPERTY_RULE, ''));
  return sheet;
}

function shadowContainer(host: HTMLElement, sheet: CSSStyleSheet): HTMLElement {
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.adoptedStyleSheets = [sheet];
  const container = document.createElement('div');
  container.className = 'dark ask-ai-root';
  shadow.appendChild(container);
  return container;
}

function boot() {
  if (window.__opspilotAskAi) return;
  window.__opspilotAskAi = true;

  const sheet = installStyles();

  // Panel + shared popup layer
  const panelHost = document.createElement('div');
  panelHost.id = 'opspilot-ask-ai';
  document.body.appendChild(panelHost);
  const popupLayer = shadowContainer(panelHost, sheet);

  const wrap = (node: ReactNode) => (
    <StrictMode>
      <PortalContainerProvider value={popupLayer}>
        <TooltipProvider delayDuration={300}>{node}</TooltipProvider>
      </PortalContainerProvider>
    </StrictMode>
  );

  createRoot(popupLayer).render(wrap(<AskAiWidget />));

  // Buttons
  const roots = new Map<HTMLElement, Root>();

  const mountButtons = () => {
    document.querySelectorAll<HTMLButtonElement>('button.js-ask-ai').forEach((btn) => {
      const incidentId = btn.dataset.incidentId;
      if (!incidentId) return;
      const host = document.createElement('span');
      host.className = 'ask-ai-host';
      host.dataset.incidentId = incidentId;
      host.style.display = 'inline-flex';
      host.style.verticalAlign = 'middle';
      const container = shadowContainer(host, sheet);
      btn.replaceWith(host);
      const root = createRoot(container);
      root.render(wrap(<AskAiButton incidentId={incidentId} />));
      roots.set(host, root);
    });
  };

  const cleanup = () => {
    for (const [host, root] of roots) {
      if (!host.isConnected) {
        root.unmount();
        roots.delete(host);
      }
    }
  };

  mountButtons();
  // Dashboard parts re-render (live refresh), so keep enhancing new buttons.
  new MutationObserver(() => {
    mountButtons();
    cleanup();
  }).observe(document.body, { childList: true, subtree: true });

  // Contract with the server-rendered fallback handler in dashboard.controller.ts
  document.addEventListener('opspilot:ask-ai', (ev) => {
    const id = (ev as CustomEvent<{ incidentId?: string }>).detail?.incidentId;
    if (!id) return;
    ev.preventDefault();
    openAskAi(id);
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot, { once: true });
} else {
  boot();
}
