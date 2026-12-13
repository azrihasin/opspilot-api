# Ask AI UI

The **Ask AI** button and its floating chat window on the OpsPilot dashboard are built with
[shadcn/ui](https://ui.shadcn.com) and [AI Elements](https://ai-sdk.dev/elements).
The rest of the dashboard stays server-rendered HTML in
`src/modules/dashboard/dashboard.controller.ts`.

This is a separate Vite + React + Tailwind v4 project with its own
`package.json`, so the API's dependencies are unchanged. It builds to one file,
`dist/ask-ai.js`, which the API serves at `/dashboard/assets/ask-ai.js` and
loads on every dashboard page.

## Build

From the `opspilot-api` root:

```bash
npm run ask-ai:install   # first time
npm run ask-ai:build     # production bundle -> ask-ai-ui/dist/ask-ai.js
npm run ask-ai:dev       # rebuild on change, then refresh the dashboard
```

`dist/` is git-ignored. If the bundle hasn't been built, the dashboard still
renders the plain server-side Ask AI button, which shows "Coming soon".

## How it stays isolated

- **Shadow DOM.** Each Ask AI button, and the chat window, renders inside its own
  shadow root that uses one shared stylesheet (`adoptedStyleSheets`).
  Tailwind's preflight and shadcn styles can't reach the dashboard, and the
  dashboard's global CSS (`button`, `table`, `section`, `code`…) can't reach
  these components.
- **Theme.** Ask AI looks exactly like the shadcn/ui and AI Elements docs:
  the stock new-york / neutral theme in dark mode, with the Geist font and
  stock component variants (`src/index.css`, `:root` → `:host`). The
  dashboard keeps its own palette and IBM Plex Sans.
- **Portals.** Radix portals normally render into `document.body`, outside the
  shadow root. Every portal in `components/ui` reads
  `lib/portal-container.tsx` and renders into the chat window's shadow root instead.
  Re-apply this patch after `shadcn add --overwrite`.
- **`@property` and `@font-face` rules.** Browsers ignore these inside shadow
  roots, so `main.tsx` moves only those rules into the page. They register
  Tailwind's `--tw-*` defaults and the Geist font family, and style nothing.
- **Works like Ask Pulse.** The chat window opens bottom-right, can be dragged
  by its header, maximized, minimized to a dock tab at the bottom centre, or
  closed. When Pulse is also minimized, the Ask AI dock tab sits next to
  Pulse's. The window's state, position and conversation are kept in
  `sessionStorage` (`opspilot-ask-ai-v1`). While the window is open or
  minimized, it sets `data-ask-ai-open` on `<html>` and the dashboard's 15 s
  auto-refresh skips reloading, the same way it does for Ask Pulse.
- **Motion (shadcn/ui).** Opening, closing, minimizing and restoring use the
  same tw-animate-css classes as shadcn's Dialog and Popover:
  `data-[state=open]:animate-in fade-in-0 zoom-in-95 slide-in-from-bottom-2`,
  the matching `animate-out` classes, and 200 ms. `lib/use-presence.ts`
  (a minimal Radix `Presence`) keeps the window mounted until its exit
  animation ends. Maximize and restore animate size, position and corner
  radius over 300 ms with `ease-in-out`, like shadcn's Sheet. A window
  restored after a page reload appears without replaying its entrance, and
  `prefers-reduced-motion` turns all motion off.

## Files

| File | Purpose |
|---|---|
| `src/main.tsx` | Mounts the buttons in place of `button.js-ask-ai` (and on later re-renders) and mounts the chat window |
| `src/AskAiButton.tsx` | Stock shadcn `Button` (`size="sm"`) with the Sparkles icon and a tooltip |
| `src/AskAiWidget.tsx` | Floating chat window and dock tab, like Ask Pulse. AI SDK `useChat` with AI Elements `Conversation`, `Message`, `Tool`, `Suggestions` and `PromptInput` |
| `src/AskAiSettingsPanel.tsx` | Settings view (gear button): OpenAI API key, model, Test connection, Remove key |
| `src/api.ts` | Client for the `/v1/ask-ai` settings endpoints |
| `src/store.ts` | Window state (open, minimized, maximized, closed), position, incident and AI SDK messages, saved to `sessionStorage` |
| `src/components/ui/*` | shadcn components, with portals patched |
| `src/components/ai-elements/*` | AI Elements components. `code-block.tsx` uses fine-grained Shiki (JSON only) to keep the single-file bundle small |

## AI backend (Vercel AI SDK)

The chat is served by the API module `src/modules/ask-ai` in opspilot-api:

| Route | Purpose |
|---|---|
| `GET /v1/ask-ai/settings` | Whether a key is set, a masked hint (`sk-…abcd`), its source and the model. Never the key itself |
| `PUT /v1/ask-ai/settings` | Save `{ apiKey?, model? }`. An empty key keeps the saved one |
| `DELETE /v1/ask-ai/settings/key` | Forget the saved key |
| `POST /v1/ask-ai/settings/test` | Make one tiny OpenAI call with the saved key, or with an unsaved key from the form |
| `POST /v1/ask-ai/chat` | AI SDK UI message stream for `useChat` (`DefaultChatTransport`) |

- **Model.** `streamText` with `@ai-sdk/openai` (Responses API), default
  `gpt-5.4-mini`, up to 8 steps per answer.
- **Read tools.** The same view Ask Pulse's MCP server exposes:
  `get_incident` (including the evidence snapshot and logs),
  `list_incidents`, `list_agents`, `get_agent_live` and `get_fix_status`.
  Plus `get_workload`: how the open incident's workload looks now (deployed
  image, pods) and which images it used before, taken from recorded rollouts,
  so a rollback uses a real image instead of a guessed tag.
- **Fixes, with your approval (`apply_fix`).** The same flow as Ask Pulse:
  the AI proposes, you confirm, then the agent applies it.
  1. The model calls `apply_fix` with an allowlisted action (`restart`,
     `set_image`, `set_memory`, `scale`) and a concrete value.
  2. The server checks it with Ask Pulse's own code (`sanitizeLlmOptions`,
     cluster prefill, `buildAgentFixPlan`). An invalid fix is turned down
     with the reason, and the model sees why. So is a fix that would change
     nothing, such as the image already deployed. A valid one becomes an AI SDK
     tool approval request, showing the exact plan, such as "Restart Docker
     container ticket-redis on vm-ticket-sim-01".
  3. The chat shows it as an AI Elements `Confirmation` card
     (`src/FixApproval.tsx`). Nothing runs until you click **Approve and
     apply**. **Deny** changes nothing.
  4. After you approve, `useChat` sends the answer back
     (`lastAssistantMessageIsCompleteWithApprovalResponses`). The server
     queues the fix with `enqueueAgentFix`, the same queue as Ask Pulse's
     "Yes, apply via Pulse".
  5. The tool keeps running until the result is known (`fix-followup.ts`).
     The agent's "succeeded" only means the change was accepted, so the server
     then watches the pods or container in the agent's heartbeats. Three
     healthy heartbeats in a row (about 30 s) count as recovered, three
     failing ones as not recovered. The card shows each stage.
  6. The model gets that outcome in the same reply. If the workload still
     fails, it proposes a different fix, with a new approval. When an image
     change fails and an earlier image is on record, the server requires that
     proposal (`prepareStep`) rather than leaving it to the prompt. After
     three fixes that did not help it stops and explains.
- **Approval safety.** Approval requests are HMAC-signed
  (`experimental_toolApprovalSecret`, key in `.opspilot/ask-ai-approval.key`),
  so the browser can't approve a fix the model didn't propose, or change
  its values. Each approved fix runs only once. The yes or no itself comes
  from the browser, as with Ask Pulse, so access to the dashboard means
  the power to approve fixes.
- **Key storage.** The settings button saves the key on the API host in
  `.opspilot/ask-ai.json` (git-ignored, mode 0600). If nothing is saved,
  `OPENAI_API_KEY` / `OPENAI_MODEL` / `OPENAI_BASE_URL` from `.env` are used.
  The dashboard has no login, so anyone who can open it can use or replace
  the key. Keep it on a trusted network.
- **ESM.** `ai` and `@ai-sdk/openai` are ES modules only, while the API builds
  to CommonJS. `ask-ai.service.ts` loads them with `await import()`, which
  TypeScript's `nodenext` setting keeps as a real dynamic import.
- **Request size.** The API's JSON body limit is 5 MB (`src/main.ts`), because
  `useChat` posts the whole conversation, including tool results.
- **Behaviour.** Minimizing to the dock keeps a reply streaming (the dock icon
  shows a spinner). Closing the window stops it. The thread is saved to
  `sessionStorage` once each reply finishes.
