# App shell, routing, auth and shared UI chrome

Scope: the whiteboard web app's entry point, router, global React contexts, Firebase wiring, the header and its dropdowns, shared dialogs (share, access denied, sign-in), the Settings page (theme, MCP status, account), the board sidebar rail, custom fonts, and build/hosting configuration for `apps/whiteboard`. Code was read at commit `fcddd8b`. Where code and docs disagree, the code is treated as correct and the disagreement is listed in [section 9](#9-observed-risks).

## 1. Purpose and summary

The app shell boots React, registers custom fonts with the patched Excalidraw package, and installs a handler that reloads the page after a deploy removes old code chunks. It then mounts the TanStack router. The root route (`AppShell`) wraps every page in theme, loading-overlay, auth and "app chrome" providers. It then decides whether to show the sign-in screen, the local-only workspace or the requested page. Inside that gate it renders a header with two portal slots (`#header-nav-slot`, `#header-status-slot`), which the workspace and board routes fill with breadcrumbs, the share button and the sync-status popover.

Authentication is Google sign-in through a Firebase popup. Anonymous Firebase users, created by the collaboration area for shared-board guests, are deliberately treated as signed out by the shell. A user can skip sign-in entirely ("Continue without signing in"), which sets a localStorage flag and keeps all boards in IndexedDB. Shared UI pieces in this area include:

- the Google Drive-style share dialog
- the sync-status and board-details popover
- the access-denied card
- the Settings page, which offers a light/dark/auto theme, a local MCP bridge status probe with start/stop buttons for the Vite dev server, and a read-only account view
- the right-hand panel rail for Library, Slides and Search
- a font-loading notice injected into Excalidraw's font picker

## 2. File inventory

| File | Lines | Responsibility | Key exports |
|---|---:|---|---|
| `apps/whiteboard/index.html` | 58 | HTML shell, SEO/OpenGraph/Twitter metadata, manifest links, pre-paint theme script (`:36-52`) | n/a |
| `apps/whiteboard/package.json` | 38 | Package `@agentic-whiteboard/whiteboard`; scripts `dev` (`vite --host 127.0.0.1`), `build` (`tsc -b && vite build`), `check`; deps (React 18, Excalidraw 0.18.1 patched, TanStack Router/Query, Radix, Firebase 12) | n/a |
| `apps/whiteboard/vite.config.ts` | 113 | Vite config: `mcp-server-control` dev middleware (`/api/mcp/start|stop|process`) and a production-mode guard for the required Firebase env vars | default config |
| `apps/whiteboard/vite.config.js` | 102 | **Generated** JS output of `vite.config.ts` (see [section 7](#viteconfigts-vs-viteconfigjs)) | default config |
| `apps/whiteboard/vite.config.d.ts` | 2 | Generated declaration for the above | n/a |
| `apps/whiteboard/public/site.webmanifest` | 15 | PWA manifest (name, icons, theme `#6b63e6`) | n/a |
| `apps/whiteboard/public/*.png, favicon.*` | n/a | Favicons, touch icon, 192/512 icons, `social-preview.png` (1200x630 OG image) | n/a |
| `apps/whiteboard/public/fonts/SOURCES.md` | 14 | Provenance and SHA-256 hashes of the 10 bundled WOFF2 fonts (OFL texts alongside) | n/a |
| `apps/whiteboard/src/main.tsx` | 22 | Boot: QueryClient, `registerWhiteboardFonts()`, `installChunkRecovery()`, render `<FontLoadingFeedback/>` and `<RouterProvider/>` under StrictMode | n/a |
| `apps/whiteboard/src/router.tsx` | 70 | Route tree, lazy `BoardEditor`/`PresentationPage`, default error screen | `router`, `HomeSearch` |
| `apps/whiteboard/src/app.tsx` | 104 | Root layout `AppShell`, provider tree, auth gate, header, cloud-workspace activation | `AppShell` |
| `apps/whiteboard/src/vite-env.d.ts` | 15 | `ImportMetaEnv` typing for `VITE_*` vars (incomplete; see risks) | n/a |
| `apps/whiteboard/src/styles.css` | 5126 | All app CSS: tokens on `:root` (`:1`), dark tokens `[data-theme='dark']` (`:32`), per-component sections | n/a |
| `apps/whiteboard/src/lib/firebase.ts` | 174 | Lazy Firebase app/Auth/Firestore/RTDB/Storage singletons, App Check, emulator wiring, Google provider | `isFirebaseConfigured`, `initAppCheck`, `getFirebaseApp`, `getFirebaseAuth`, `getFirestoreDb`, `getFirebaseRtdb`, `getFirebaseStorage`, `getFirebaseAppCheck`, `getSyncAccessFunctionRegion`, `googleProvider` |
| `apps/whiteboard/src/lib/auth-context.tsx` | 98 | Firebase auth state (non-anonymous only), Google popup sign-in, sign-out, 5 s initial-state timeout | `AuthProvider`, `useAuth` |
| `apps/whiteboard/src/lib/user-context.tsx` | 111 | Display profile (first/last/email) derived from the Firebase user and cached in localStorage; initials; logout | `UserProvider`, `useUser`, `getInitials`, `UserProfile` |
| `apps/whiteboard/src/lib/theme-context.tsx` | 76 | Theme mode light/dark/auto, system-theme listener, writes `data-theme` and `.dark` on `<html>` | `ThemeProvider`, `useTheme`, `ThemeMode`, `ResolvedTheme` |
| `apps/whiteboard/src/lib/app-chrome-context.tsx` | 18 | `presentationActive` flag that hides the header | `AppChromeProvider`, `useAppChrome` |
| `apps/whiteboard/src/lib/chunk-recovery.ts` | 18 | `vite:preloadError` handler: guarded auto-reload | `installChunkRecovery`, `CHUNK_RECOVERY_KEY` |
| `apps/whiteboard/src/lib/utils.ts` | 4 | `cn()` = `twMerge(clsx(...))` | `cn` |
| `apps/whiteboard/src/components/workspace-loading.tsx` | 57 | Single global loading overlay; components declare loading phases | `GlobalLoadingProvider`, `WorkspaceLoading` |
| `apps/whiteboard/src/components/board-loading.tsx` | 26 | Board-route Suspense fallback; listens to `board-load:<id>` progress events | `BoardLoading` |
| `apps/whiteboard/src/components/sign-in-screen.tsx` | 36 | Full-page sign-in card (Google / continue locally) | `SignInScreen` |
| `apps/whiteboard/src/components/user-dropdown.tsx` | 50 | Avatar menu: Preferences, Logout | `UserDropdown` |
| `apps/whiteboard/src/components/access-denied.tsx` | 98 | "You need access" card for boards/projects | `AccessDenied` |
| `apps/whiteboard/src/components/share-modal.tsx` | 808 | Share dialog for boards and projects (people, roles, general access, copy link) | `ShareModal`, `ShareModalProps` |
| `apps/whiteboard/src/components/sync-status-dropdown.tsx` | 461 | Header popover: save/sync state, conflict actions, history-upload status, board details | `SyncStatusDropdown`, `EditorStatus`, `SyncStatusDropdownProps` |
| `apps/whiteboard/src/components/use-history-sync-status.ts` | 97 | Counts pending/blocked board-history outbox entries for the current user and board | `useHistorySyncStatus` |
| `apps/whiteboard/src/components/board-info-dropdown.tsx` | 238 | Read-only board-details popover (used for read-only boards) | `BoardInfoDropdown`, `BoardInfoDropdownProps` |
| `apps/whiteboard/src/components/ui/button.tsx` | 22 | shadcn-style CVA button (`ui-button--default/outline/ghost`, `--icon`) | `Button`, `ButtonProps` |
| `apps/whiteboard/src/components/ui/input.tsx` | 10 | `ui-input` wrapper | `Input`, `InputProps` |
| `apps/whiteboard/src/components/ui/accordion.tsx` | 38 | Radix accordion wrappers | `Accordion`, `AccordionItem`, `AccordionTrigger`, `AccordionContent` |
| `apps/whiteboard/src/components/ui/accordion.css` | 15 | Accordion styles and animations (respects reduced motion) | n/a |
| `apps/whiteboard/src/features/settings/settings-page.tsx` | 386 | `/settings` page: Preferences (theme), MCP Server, Account and data download | `SettingsPage` |
| `apps/whiteboard/src/features/settings/use-mcp-status.ts` | 392 | Probes `ws://127.0.0.1:8787` and the browser's local-network permission; calls the dev-server start/stop endpoints | `useMcpStatus`, `McpServerStatus`, `McpStatusInfo`, `DeviceAccessPermissionState` |
| `apps/whiteboard/src/features/sidebar/board-sidebar.tsx` | 107 | Excalidraw `DefaultSidebar` with Slides tab plus an app-owned icon rail | `BoardSidebar` |
| `apps/whiteboard/src/features/sidebar/sidebar-preferences.ts` | 17 | Persisted "sidebar docked" preference | `readSidebarPinned`, `saveSidebarPinned` |
| `apps/whiteboard/src/features/fonts/whiteboard-fonts.ts` | 272 | Font registry (IDs persisted in scenes) and registration with patched Excalidraw | `WHITEBOARD_FONTS`, `registerWhiteboardFonts` |
| `apps/whiteboard/src/features/fonts/font-loading.ts` | 120 | External-store font load state, background preload queue (2 workers), retry | `FontLoadState`, `getFontLoadSnapshot`, `subscribeToFontLoading`, `retryFailedFonts`, `scheduleWhiteboardFontPreload` |
| `apps/whiteboard/src/features/fonts/font-loading-feedback.tsx` | 54 | Portals a status/retry notice into Excalidraw's font picker; annotates font buttons | `FontLoadingFeedback` |

## 3. Routes and navigation

All routes are children of `rootRoute` (`component: AppShell`, `apps/whiteboard/src/router.tsx:12`). The auth gate in `apps/whiteboard/src/app.tsx:60-74` applies to every route.

| Path | Component | Params / search | Auth requirement (from `app.tsx:60-66`) | Defined at |
|---|---|---|---|---|
| `/` | `WorkspaceHome` | search `projectId?: string` (validated) | Signed-in non-anonymous user **or** local-workspace flag. Exception: `/?projectId=…` is always allowed (project share links) | `router.tsx:18-25` |
| `/projects/$projectId` | `WorkspaceHome` | `projectId` | Signed-in or local flag (no deep-link exception) | `router.tsx:26-30` |
| `/settings` | `SettingsPage` | search `tab` = `preferences`, `mcp` or `account` (not validated by the router; parsed in `settings-page.tsx:23-31`) | Signed-in or local flag | `router.tsx:31` |
| `/boards/$boardId` | `BoardEditor` (lazy, `Suspense` fallback `BoardLoading`) | `boardId` | **Always allowed**; the editor itself decides on access and renders `AccessDenied` | `router.tsx:32-40` |
| `/presentations/$boardId` | `PresentationPage` (lazy, fallback is a plain `<div>`) | `boardId` | **Always allowed**; header hidden | `router.tsx:41-49` |

How navigation works:

- **Router setup.** `createRouter({ routeTree, defaultPreload: 'intent', defaultErrorComponent })` (`router.tsx:51-65`). The error component is a "Could not load this page" card with a Reload button. No `notFoundComponent` is configured, so unknown paths fall back to TanStack's default.
- **Links and imperative navigation.** The brand logo is `<Link to="/">` (`app.tsx:81`). The user menu calls `navigate({ to: '/settings' })` (`user-dropdown.tsx:35`). Settings tabs call `navigate({ to: '/settings', search: { tab } })` (`settings-page.tsx:36-38`). `AccessDenied` navigates to `/` after "Switch account" or "Go to workspace" (`access-denied.tsx:66,78`).
- **Header slots.** Routes do not own the header. They portal into `#header-nav-slot` (`app.tsx:87`) and `#header-status-slot` (`app.tsx:90`). Callers are `features/workspace/workspace-home.tsx:44-52` and `routes/board-editor.tsx:1072-1079`.
- **Presentation mode.** On `/presentations/*`, or whenever `presentationActive` is true, the header is not rendered (`app.tsx:39,78`). The flag is set by `PresentationView` (`routes/presentation.tsx:42-46`), which `board-editor.tsx:3290` also renders for boards shared with the "Present" role.
- **Brand name.** It is hidden on `/boards/*` and `/projects/*` (`app.tsx:41,85`).

## 4. Provider and context tree

```mermaid
flowchart TD
  SM["StrictMode (main.tsx:16)"] --> QCP["QueryClientProvider<br/>retry 1, no refetch on focus (main.tsx:12,17)"]
  QCP --> FLF["FontLoadingFeedback (main.tsx:18)<br/>global, outside router"]
  QCP --> RP["RouterProvider (main.tsx:19)"]
  RP --> AS["AppShell = root route component (app.tsx:13)"]
  AS --> TP["ThemeProvider (theme-context.tsx:32)"]
  TP --> GLP["GlobalLoadingProvider (workspace-loading.tsx:7)<br/>renders the single overlay"]
  GLP --> AP["AuthProvider (auth-context.tsx:20)"]
  AP --> ACP["AppChromeProvider (app-chrome-context.tsx:9)"]
  ACP --> AA["AuthenticatedApp (app.tsx:27) – gate"]
  AA -->|"loading"| WL["WorkspaceLoading phase"]
  AA -->|"signed out & not local"| SIS["SignInScreen"]
  AA -->|"otherwise"| UP["UserProvider (user-context.tsx:55)"]
  UP --> HDR["header (unless presentation)<br/>logo · #header-nav-slot · #header-status-slot · UserDropdown/Sign in"]
  UP --> OUT["Outlet → route component"]
```

| Context | State held | Persistence | Consumers |
|---|---|---|---|
| `QueryClient` | TanStack Query cache | memory | workspace area (`workspace-home` queries) |
| `ThemeContext` | `mode` (`light`, `dark` or `auto`), `resolvedTheme`, `setMode` | localStorage `agentic-whiteboard:theme:v1` (`theme-context.tsx:12`); also read pre-paint by `index.html:39` | settings, board-editor, presentation, history dialog, board preview |
| Loading context | `Map<id, {message, percentage?}>`; the overlay shows the most recently **inserted** phase (`workspace-loading.tsx:17`) | memory | `app.tsx:56`, `board-loading.tsx`, `workspace-home.tsx:190` |
| `AuthContext` | `user` (Firebase `User` or null; anonymous mapped to null), `isLoading`, `error`, `signInWithGoogle`, `signOutUser`, `isConfigured` | Firebase Auth persistence; DEV only: `agentic-whiteboard:e2e-user` override (`auth-context.tsx:34-44`) | app, user-context, share modal, dropdowns, access denied, workspace home, board editor, presentation |
| `AppChromeContext` | `presentationActive`, `setPresentationActive` | memory | `app.tsx:36`, `routes/presentation.tsx:42` |
| `UserContext` | `user` profile `{firstName,lastName,email}`, `initials`, `fullName`, `updateUser` (unused), `logout` | localStorage `agentic-whiteboard:user:v1` (`user-context.tsx:18`) | user dropdown, settings, share modal, sync/board-info dropdowns |
| Module-level stores (not React context) | Font load snapshot (`font-loading.ts:7-12`); Firebase singletons (`firebase.ts:35-42`) | memory | fonts UI, every Firebase caller |

Other browser-storage keys owned by this area:

| Key | Storage | Owner |
|---|---|---|
| `agentic-whiteboard:local-workspace` | localStorage | `app.tsx:31,70` |
| `agentic-whiteboard:sidebar-pinned:v1` | localStorage | `sidebar-preferences.ts:1` |
| `agentic-whiteboard:chunk-recovery` | sessionStorage | `chunk-recovery.ts:1` |

## 5. User-visible features

### Header and authentication

| Feature | Behavior | Implementation |
|---|---|---|
| Pre-paint theme | Inline script applies `data-theme` and `.dark` before React loads, so there is no flash of the wrong theme | `apps/whiteboard/index.html:36-52` |
| Global loading overlay | One spinner with a message and optional `NN%`; components register phases instead of drawing their own spinner | `apps/whiteboard/src/components/workspace-loading.tsx:7-56` |
| Board load progress | Percentage from `board-load:<boardId>` CustomEvents (`{completed,total}`) | `apps/whiteboard/src/components/board-loading.tsx:10-24` |
| Sign-in screen | "Continue with Google" (disabled when Firebase is not configured, with a hint) and "Continue without signing in"; shows auth error | `apps/whiteboard/src/components/sign-in-screen.tsx:15-32` |
| Local-only mode | Sets the localStorage flag and skips the gate | `apps/whiteboard/src/app.tsx:69-72` |
| Header | Brand logo/home link, nav slot, status slot, avatar menu or **Sign in** button (Google popup) | `apps/whiteboard/src/app.tsx:78-99` |
| User menu | Initials avatar, name and email, **Preferences** (→ `/settings`), **Logout** (clears cached profile and signs out of Firebase) | `apps/whiteboard/src/components/user-dropdown.tsx:10-48`; `apps/whiteboard/src/lib/user-context.tsx:87-95` |
| Access denied card | "You need access": shows the signed-in email; **Switch account** (sign out, then go to `/`), **Go to workspace**, or **Sign in with Google** | `apps/whiteboard/src/components/access-denied.tsx:41-96` |
| Route error screen | "Could not load this page" with a **Reload** button | `apps/whiteboard/src/router.tsx:54-64` |

### Settings (`/settings`)

| Feature | Behavior | Implementation |
|---|---|---|
| Tabs | Preferences, MCP Server (with a status dot), Account; the selected tab is kept in the URL `?tab=` | `apps/whiteboard/src/features/settings/settings-page.tsx:51-90` |
| Theme | Light, Dark, or Auto (follows the OS, live via `matchMedia` change) | `settings-page.tsx:112-142`; `apps/whiteboard/src/lib/theme-context.tsx:36-56` |
| MCP status indicator | Badge reads Running, Checking…, Permission Blocked or Not running. It comes from a 2.5 s WebSocket probe of `VITE_MCP_BRIDGE_URL` (default `ws://127.0.0.1:8787`) plus the Local Network Access permission query | `settings-page.tsx:159-262`; `apps/whiteboard/src/features/settings/use-mcp-status.ts:24-42,71-199` |
| MCP Start/Stop server | POSTs to `/api/mcp/start` or `/api/mcp/stop`, which exist only on the Vite dev server. Start spawns `pnpm --filter @agentic-whiteboard/mcp dev`, then polls the bridge 10 times at 600 ms intervals | `use-mcp-status.ts:233-304`; `apps/whiteboard/vite.config.ts:32-95` |
| MCP Re-check permission / Check status | Re-queries the permission, sends a `no-cors` fetch to `http://127.0.0.1:8787/` to trigger the browser prompt, then re-probes | `use-mcp-status.ts:201-231`; `settings-page.tsx:186-259` |
| MCP details | Bridge URL, last-checked time, a "Browser access blocked" help box, offline and running notices | `settings-page.tsx:264-306` |
| Auto re-check | On permission change events and on window focus | `use-mcp-status.ts:306-357` |
| Account | Read-only first name, last name and email from the Google profile | `settings-page.tsx:311-363` |
| Download your boards | Opens `DownloadBoardsModal` (workspace area) | `settings-page.tsx:42,364-378` |

### Share dialog

| Feature | Behavior | Implementation |
|---|---|---|
| Opening | Radix dialog; cannot close while a save is in flight | `apps/whiteboard/src/components/share-modal.tsx:382-387` |
| Help popover | Explains Restricted, Anyone with link, Present, and Viewer vs Editor. Escape closes the popover, not the dialog | `share-modal.tsx:391-393,408-448` |
| Project inheritance banner | Shown for boards inside a project. Says whether the board uses project access; offers **Use project access** to re-inherit | `share-modal.tsx:455-480` |
| Add people | Email input validated by regex. **Enter** or **Add** grants Viewer. Key events are stopped from reaching Excalidraw shortcuts (except Escape) | `share-modal.tsx:275-317,482-514` |
| People list | Owner row (photo or initial, "(you)", Owner badge); project collaborators marked "Via project"; invited collaborators with a role menu (Viewer, Editor, Present, **Remove access**) | `share-modal.tsx:517-653` |
| General access | Restricted or Anyone with the link; role (Viewer, Editor, Present) when public; descriptive sentence | `share-modal.tsx:656-786` |
| Copy Link | Copies `shareUrl` or `${origin}/boards/${boardId}`; shows "Link copied" for 2.5 s; clipboard errors are shown | `share-modal.tsx:344-355,790-798` |
| Done | Re-saves only if an earlier save failed (`needsSave`), then closes | `share-modal.tsx:357-375,800-802` |

### Board chrome, sync status and fonts

| Feature | Behavior | Implementation |
|---|---|---|
| Sync status popover (editable boards) | Info button in the header. Colored state row with title and description for 8 `EditorStatus` values. Uses `data-sync-status`, `data-history-*` and `data-testid="board-info-open"` | `apps/whiteboard/src/components/sync-status-dropdown.tsx:24-32,59-125,259-299` |
| Conflict resolution buttons | **Save local draft as new board**, **Download local draft**, **Keep Local Version** (callbacks from the board editor) | `sync-status-dropdown.tsx:301-335` |
| Sync error banner | `lastSyncError` for "Sync failed" and "Local save failed" | `sync-status-dropdown.tsx:337-342` |
| History upload status | "Board synced; history pending/failed/unavailable/checking"; pending-count text; history error banner | `sync-status-dropdown.tsx:190-221,344-354`; `apps/whiteboard/src/components/use-history-sync-status.ts` |
| Board details | Filename `<name>.excalidraw` with copy button, version `v<revision>`, owner (signed-in users only), last updated (absolute and relative), created, file size and element count (computed only while open) | `sync-status-dropdown.tsx:223-257,360-456` |
| Board details (read-only boards) | Same details without sync state | `apps/whiteboard/src/components/board-info-dropdown.tsx:59-238`; chosen at `apps/whiteboard/src/routes/board-editor.tsx:3475-3503` |
| Panel rail | Vertical rail portaled into the editor container: **Library**, **Slides** (tooltip `Slides · N`), **Search** toggle the native default sidebar's tab (clicking the active tab closes it); **Help** opens Excalidraw's help dialog (Excalidraw's own `?` shortcut also works); footer actions slot | `apps/whiteboard/src/features/sidebar/board-sidebar.tsx:8-12,70-104` |
| Sidebar header | Slides tab shows the caller's `slidesHeader`; other tabs show the title | `board-sidebar.tsx:58-66` |
| Sidebar docking preference | Native dock toggle persisted to localStorage; read by the board editor at mount | `board-sidebar.tsx:57`; `apps/whiteboard/src/features/sidebar/sidebar-preferences.ts` |
| Font catalogue | 20 fonts in Excalidraw's picker: 10 local system fonts (Arial, Times New Roman, Helvetica id 2, Verdana, Georgia, Courier New, Trebuchet MS, Tahoma, Segoe UI, Calibri) and 10 bundled WOFF2 files (Roboto, Open Sans, Inter, Lato, Montserrat, Poppins, Noto Sans, Merriweather, Playfair Display, Fira Code) | `apps/whiteboard/src/features/fonts/whiteboard-fonts.ts:5-256` |
| Background font preload | After the editor's first two frames, during idle time (timeout 3 s, or 1 s `setTimeout` fallback), loads the bundled fonts two at a time | `apps/whiteboard/src/features/fonts/font-loading.ts:66-120`; called from `routes/board-editor.tsx:2738-2741` |
| Font loading notice | Inside the font picker: "Loading fonts… You can keep editing.", the offline message, or "Some fonts couldn't load" with a **Retry fonts** button. Each font button gets a tooltip and `aria-busy` | `apps/whiteboard/src/features/fonts/font-loading-feedback.tsx:20-53` |
| Chunk-load recovery | Silent single reload after a deploy, at most once per 60 s, never while an Excalidraw surface is mounted | `apps/whiteboard/src/lib/chunk-recovery.ts:4-18` |
| Link previews / install | OpenGraph and Twitter cards, `theme-color`, PWA manifest (`display: standalone`, no service worker) | `apps/whiteboard/index.html:6-35`; `apps/whiteboard/public/site.webmanifest` |

Keyboard behavior owned by this area:

- **Enter** in the share email field adds a person (`share-modal.tsx:499-502`).
- **Escape** inside the share help popover closes only the popover (`share-modal.tsx:391-393,424`).
- All other keys typed in the share email field are kept from reaching Excalidraw (`share-modal.tsx:498`).
- Radix supplies the standard menu and dialog keyboard handling.
- No global shortcuts are registered by the shell.

## 6. Key flows

### 6.1 App boot

```mermaid
sequenceDiagram
  participant HTML as index.html
  participant Main as main.tsx
  participant Ex as patched Excalidraw
  participant Router as TanStack Router
  participant Shell as AppShell/AuthenticatedApp
  participant FB as firebase.ts
  HTML->>HTML: inline script sets data-theme (index.html:36-52)
  HTML->>Main: load /src/main.tsx
  Main->>Ex: registerWhiteboardFonts() → registerCustomFonts (whiteboard-fonts.ts:260-272)
  Main->>Main: installChunkRecovery() (chunk-recovery.ts:4)
  Main->>Router: render RouterProvider
  Router->>Shell: root route AppShell
  Shell->>FB: AuthProvider effect → getFirebaseAuth() → initializeApp + App Check (+ emulators)
  Shell-->>Shell: isLoading → WorkspaceLoading("Loading boards…"/board/presentation)
  FB-->>Shell: onAuthStateChanged(user) or 5 s timeout
  alt signed out, not local, not board/presentation/?projectId
    Shell->>Shell: render SignInScreen
  else
    Shell->>Shell: UserProvider + header + Outlet
    Shell->>Shell: useLayoutEffect: activate/deactivate cloud workspace (app.tsx:43-52)
  end
```

### 6.2 Sign-in and anonymous handling

```mermaid
flowchart TD
  A["onAuthStateChanged(user)"] --> B{"user && !user.isAnonymous?"}
  B -- yes --> C["setUser(user)"]
  B -- no --> D{"import.meta.env.DEV?"}
  D -- yes --> E["user = JSON(localStorage 'agentic-whiteboard:e2e-user') or null"]
  D -- no --> F["setUser(null)"]
  C --> G["isLoading=false"]
  E --> G
  F --> G
  G --> H{"route/gate (app.tsx:60-66)"}
  H -- "signed in" --> I["activateCloudWorkspace(uid)"]
  H -- "null & local flag, board, presentation, ?projectId" --> J["deactivateCloudWorkspace(); render page"]
  H -- "null otherwise" --> K["SignInScreen"]
  K -- "Continue with Google" --> L["signInWithPopup(googleProvider, prompt=select_account)"]
  L --> A
  K -- "Continue without signing in" --> M["localStorage local-workspace=true"]
```

Anonymous Firebase sessions are created outside this area by `features/collaboration/anonymous-user.ts:88` for guests on shared boards. The shell maps them to `user = null`, so guests see the header's **Sign in** button. `useHistorySyncStatus` is the exception: it reads `getFirebaseAuth().currentUser` directly and therefore also sees anonymous UIDs (`use-history-sync-status.ts:10-18`).

### 6.3 Chunk-load recovery after a deploy

```mermaid
sequenceDiagram
  participant Tab as Open tab (old build)
  participant Host as Firebase Hosting
  participant CR as chunk-recovery.ts
  Tab->>Host: import('/assets/board-editor-OLD.js')
  Host-->>Tab: 200 index.html (SPA rewrite "**" → /index.html)
  Tab->>CR: window 'vite:preloadError'
  alt document has .excalidraw element (editor/presentation mounted)
    CR-->>Tab: return (no reload; router error screen offers Reload)
  else sessionStorage stamp < 60 s old or storage throws
    CR-->>Tab: return (manual Reload only)
  else
    CR->>CR: sessionStorage['agentic-whiteboard:chunk-recovery']=now
    CR->>Tab: location.reload() → fetches new index.html (Cache-Control no-cache)
  end
```

The handler never calls `event.preventDefault()`, so the import error still propagates to `defaultErrorComponent` when no reload happens (`router.tsx:54-64`). The hosting headers and rewrite live in `firebase.json` (`hosting.headers` and `hosting.rewrites`).

### 6.4 Share dialog (UI level)

```mermaid
sequenceDiagram
  participant U as User
  participant SM as ShareModal
  participant SS as sharingService / onSaveConfig
  U->>SM: open
  alt initialConfig or cached board config
    SM->>SM: use the config with the higher accessRevision (share-modal.tsx:76-82)
  else project with no initialConfig
    SM->>SM: error "Sharing settings are unavailable…" (84-88)
  else board
    SM->>SS: getShareConfig(boardId, owner/scene seed) → setShareConfig (94-114)
  end
  U->>SM: change access/role/add/remove email
  SM->>SM: optimistic setShareConfig(updated); controls disabled while saving
  SM->>SS: persistShare → onSaveConfig(config) ?? saveShareConfig(config) (185)
  alt success
    SS-->>SM: committed config → setShareConfig; onShareConfigSaved()
  else error
    SM->>SM: roll back to previous effectiveConfig; show error
    opt code functions/aborted (revision conflict)
      SM->>SS: reload getShareConfig / projectService.list(…, true)
    end
  end
  U->>SM: Done → re-save if needsSave, then close
```

Board edits inside a project always write `inheritProjectAccess: false` plus the displayed access and role. This stops project invitees from being copied into the board's own invitations (`share-modal.tsx:170-178`).

### 6.5 Sync status computation

```mermaid
flowchart TD
  BE["board-editor computes EditorStatus 'state'<br/>(routes/board-editor.tsx, other area)"] --> SSD["SyncStatusDropdown"]
  SSD --> C1{"cloudSyncEnabled = cloudHistoryEnabled && isFirebaseConfigured"}
  C1 --> H["useHistorySyncStatus(boardId, enabled, open)"]
  H --> H1["identity = auth.currentUser.uid (incl. anonymous)"]
  H1 --> H2["refresh(): boardHistoryStore.listOutbox(boardId)<br/>filter identity match && !receipt"]
  H2 --> H3["pending = count; failed = retryState 'blocked'; error = first lastError"]
  H3 -. "triggered by" .-> T["mount · 'board-history-local-save' · 'board-history-sync-status' · 'board-sync:&lt;id&gt;' · focus · visibilitychange · 2 s interval while popover open"]
  SSD --> D{"state == 'Synced' and (pending or error or checking)?"}
  D -- no --> BASE["getStatusConfig(state) (sync-status-dropdown.tsx:59-125)"]
  D -- "failed > 0" --> F1["'Board synced; history upload failed' (error)"]
  D -- "error" --> F2["'Board synced; history status unavailable' (error)"]
  D -- "pending/checking" --> F3["'Board synced; history pending/checking' (local)"]
```

| `EditorStatus` | Title shown | Color theme |
|---|---|---|
| Loading board | Loading board | saving |
| Saving | Saving (spinning icon) | saving |
| Synced locally | Synced locally ("Saved to this device only" or "Syncing to cloud") | local |
| Synced | All changes saved (unless history is pending; see diagram) | synced |
| Sync failed | Cloud sync paused | error |
| Conflict | Sync conflict (plus action buttons) | conflict |
| Local save failed | Local save failed | error |
| Project deleted | Project deleted | error |

### 6.6 MCP status probe

```mermaid
flowchart LR
  S["checkStatus()"] --> P{"permissions.query: loopback-network → local-network → local-network-access"}
  P -- denied --> B["status = blocked"]
  P -- "granted/prompt/unknown" --> W["new WebSocket(bridgeUrl), 2.5 s timeout"]
  W -- onopen --> R["running (socket closed after 500 ms)"]
  W -- "onerror/onclose/timeout" --> Q{"re-query permission"}
  Q -- denied --> B
  Q -- else --> O["offline"]
```

## 7. Configuration, environment and Firebase wiring

### Environment variables

| Variable | Used at | Declared in `vite-env.d.ts` | Purpose |
|---|---|---|---|
| `VITE_FIREBASE_API_KEY`, `_AUTH_DOMAIN`, `_PROJECT_ID`, `_APP_ID` | `lib/firebase.ts:21-33`; required in production builds by `vite.config.ts:99-110` | yes | `isFirebaseConfigured` needs all four; otherwise the app runs local-only and the Google button is disabled |
| `VITE_FIREBASE_STORAGE_BUCKET`, `_MESSAGING_SENDER_ID` | `firebase.ts:25-26` | yes | Firebase config |
| `VITE_FIREBASE_DATABASE_URL` | `firebase.ts:28-30` | yes | RTDB URL; defaults to `https://<projectId>-default-rtdb.firebaseio.com` |
| `VITE_USE_FIREBASE_EMULATOR` | `firebase.ts:52,99,126,138,148,158` | yes | `'true'` connects Auth, Firestore, RTDB and Storage to emulators and disables App Check |
| `VITE_FIREBASE_AUTH_EMULATOR_PORT` (9099), `_FIRESTORE_EMULATOR_PORT` (8080), `_DATABASE_EMULATOR_PORT` (9000), `_STORAGE_EMULATOR_PORT` (9199) | `firebase.ts:103-117` | **no** | Emulator ports; host is `window.location.hostname` (`firebase.ts:100`). Defaults match `firebase.json` `emulators` |
| `VITE_RECAPTCHA_SITE_KEY` (alias `VITE_FIREBASE_APPCHECK_KEY`) | `firebase.ts:54` | yes | App Check site key for `ReCaptchaEnterpriseProvider` (`firebase.ts:78-81`). Without it App Check is inactive (warning in production off localhost) |
| `VITE_FIREBASE_APPCHECK_DEBUG_TOKEN` | `firebase.ts:63-68` | yes | In DEV **or on localhost/127.0.0.1/[::1]**, sets `self.FIREBASE_APPCHECK_DEBUG_TOKEN` (a value of `true` or unset means auto-generate) |
| `VITE_FIREBASE_SYNC_ACCESS_FUNCTION_REGION` | `firebase.ts:169-171` (consumed by `features/sharing/project-service.ts` and `features/collaboration/connection-epoch-service.ts`) | **no** | Region of the sync-access callable functions; no fallback by design (`.env.example`) |
| `VITE_MCP_BRIDGE_URL` | `features/settings/use-mcp-status.ts:45` | **no** | Bridge WebSocket URL for the settings probe; default `ws://127.0.0.1:8787` |
| `BASE_URL` (Vite built-in) | `whiteboard-fonts.ts:268` | built-in | Font URL prefix `…/fonts/<file>.woff2` |
| `DEV` / `PROD` (Vite built-in) | `auth-context.tsx:34`, `firebase.ts:63,71` | built-in | DEV-only e2e user override; App Check behavior |

`firebase.ts:14-19` falls back to `process.env` when `import.meta.env` is missing, for Node or tsx tests.

### Firebase projects and env files

- **Env files.** `apps/whiteboard/.env.development` targets the dev project; its header comment names `open-excalidraw-dev-2`, and the file leaves `VITE_RECAPTCHA_SITE_KEY` empty. `apps/whiteboard/.env.production` targets `open-excalidraw-b2ab4`, which is the hosted site `https://open-excalidraw-b2ab4.web.app/`. Both files are git-ignored (`.gitignore`: `.env.*` except `.env.example`). Vite picks the file from the mode: `pnpm dev` uses `development`, `vite build` uses `production`. `--mode e2e` (used by `test:slides:prod`) loads neither file and skips the production env guard.
- **Emulator vs production.** There is no automatic selection. Emulators are used only when `VITE_USE_FIREBASE_EMULATOR=true` is present in the active env. Otherwise the app talks to whichever project the env file names.
- **Initialization.** Initialization is lazy. `getFirebaseApp()` runs `initializeApp` and `initAppCheck` once (`firebase.ts:89-96`). Each service getter creates its instance and then connects it to the emulator once, tracked in a `connectedEmulators` set (`firebase.ts:98-120`). Firestore uses `persistentLocalCache` with `persistentMultipleTabManager` (`firebase.ts:135-137`).
- **Google provider.** It always shows the account chooser (`prompt: 'select_account'`, `firebase.ts:173-174`).
- **Hosting.** `firebase.json` serves `apps/whiteboard/dist` with `Cache-Control: no-cache, must-revalidate` on everything, plus an SPA rewrite `** → /index.html`. Because of this rewrite, removed chunks and `/api/*` paths return the HTML shell in production.

### `vite.config.ts` vs `vite.config.js`

`apps/whiteboard/tsconfig.node.json` is a `composite` project that includes `vite.config.ts` but sets neither `noEmit` nor `outDir`. As a result, `tsc -b`, which runs in `pnpm build` and `pnpm check`, emits `vite.config.js` and `vite.config.d.ts` next to the source. Both generated files are committed. Vite 8.3.0 resolves config files in the order `vite.config.js`, `.mjs`, `.ts`, … (`node_modules/vite/dist/node/chunks/node.js:706-713`), so **the generated `.js` is the file Vite actually loads**. The two files currently match apart from line endings. An edit to `vite.config.ts` takes effect only after the next `tsc -b` regenerates the `.js`.

Other config notes:

- The config adds only the MCP-control plugin. There is no `@vitejs/plugin-react`, so JSX is compiled by Vite's built-in transform under `tsconfig.json` `jsx: react-jsx`, and there is no React Fast Refresh.
- The dev server binds to `127.0.0.1` (`package.json:7`).

## 8. Cross-area touchpoints

**This area calls into:**

| Callee (area) | From | Why |
|---|---|---|
| `features/workspace/workspace-api.ts` `activateCloudWorkspace(uid)` / `deactivateCloudWorkspace()` | `app.tsx:43-52` | Switch the workspace between cloud and local whenever the auth user changes (skipped in presentation mode) |
| `features/workspace/workspace-home.tsx` | `router.tsx:4,24,29` | `/` and `/projects/$projectId` |
| `routes/board-editor.tsx`, `routes/presentation.tsx` (lazy) | `router.tsx:8-11` | Board and presentation routes |
| `features/workspace/download-boards-modal.tsx` | `settings-page.tsx:2,42` | "Download your boards" |
| `features/sharing/sharing-service.ts` (`getShareConfig`, `saveShareConfig`, `cachedShareConfig`, types) | `share-modal.tsx:6,60,76,95,185,193` | Load and save board share policy |
| `features/sharing/project-service.ts` `list(id, true)` | `share-modal.tsx:195` | Refresh the project policy after an `functions/aborted` conflict |
| `@agentic-whiteboard/storage` `boardHistoryStore.listOutbox` (dynamic import) and `BoardScene` type | `use-history-sync-status.ts:38`; `share-modal.tsx:10` | History outbox counts; scene type |
| `@excalidraw/excalidraw` **patched** `registerCustomFonts`, `loadCustomFonts`, `DefaultSidebar.onDock`; CSS | `whiteboard-fonts.ts:1`, `font-loading.ts:1`, `board-sidebar.tsx:56-57`, `main.tsx:9` | Implemented in `patches/@excalidraw__excalidraw@0.18.1.patch` |
| Vite dev-server middleware → `pnpm --filter @agentic-whiteboard/mcp dev` (packages/mcp) | `use-mcp-status.ts:241,295`; `vite.config.ts:48` | Start and stop the MCP process locally |
| MCP browser bridge WebSocket (packages/mcp) | `use-mcp-status.ts:106,253` | Liveness probe only; no protocol messages are sent |

**Called by other areas:**

| Export | Callers |
|---|---|
| `lib/firebase.ts` getters | `features/sharing/*`, `features/collaboration/*`, `features/scenes/scene-service.ts`, `features/assets/scene-assets.ts`, `features/workspace/{workspace-api,history-sync,export-boards}.ts`, `features/mcp-bridge/slide-data-operations.ts`, `routes/board-editor.tsx` |
| `useAuth` | `routes/board-editor.tsx`, `routes/presentation.tsx`, `features/workspace/{workspace-home,board-preview}.tsx` |
| `useTheme` | `routes/board-editor.tsx`, `routes/presentation.tsx`, `features/history/history-dialog.tsx`, `features/workspace/board-preview.tsx` |
| `useAppChrome` | `routes/presentation.tsx:42` |
| `ShareModal` | `routes/board-editor.tsx:3223`, `features/workspace/workspace-home.tsx:408`, `features/workspace/project-actions.tsx` (project link `/?projectId=…`) |
| `AccessDenied` | `routes/board-editor.tsx:3297`, `features/workspace/workspace-home.tsx:198` |
| `SyncStatusDropdown`, `BoardInfoDropdown` | `routes/board-editor.tsx:3475-3503` (portaled into `#header-status-slot`) |
| `BoardLoading`, `WorkspaceLoading` | `routes/board-editor.tsx:3334`, `features/workspace/workspace-home.tsx:190` |
| `BoardSidebar` | `features/slides/slides-panel.tsx:185` |
| `readSidebarPinned`, `scheduleWhiteboardFontPreload` | `routes/board-editor.tsx:88,2740` |
| `components/ui/*` | `features/workspace/*` (button, input), `features/history/history-dialog.tsx` (accordion) |

**Window events consumed by this area (producers are elsewhere):**

| Event | Producers |
|---|---|
| `board-load:<boardId>` | `features/scenes/scene-service.ts`, `features/history/history-service.ts` |
| `board-sync:<boardId>` | `features/workspace/workspace-api.ts`, `routes/board-editor.tsx` |
| `board-history-local-save` | `features/workspace/workspace-api.ts`, `features/slides/*`, `routes/board-editor.tsx` |
| `board-history-sync-status` | `features/workspace/history-sync.ts` |
| `vite:preloadError` | Vite runtime |

## 9. Observed risks

### Likely bugs and race conditions

| # | Location | Issue | Why it matters |
|---|---|---|---|
| 1 | `apps/whiteboard/src/app.tsx:70` | `localStorage.setItem` in "Continue without signing in" is not wrapped in try/catch, although the read at `:30-34` is | When storage is blocked the click throws and the user cannot leave the sign-in screen |
| 2 | `apps/whiteboard/src/components/access-denied.tsx:88` + `apps/whiteboard/src/lib/auth-context.tsx:69-74` | The default sign-in path calls `signInWithGoogle`, which swallows errors into `AuthContext.error`; `AccessDenied` renders only its local `error` | A blocked or cancelled popup on a denied board shows no message. The header **Sign in** button (`app.tsx:94`) has the same gap |
| 3 | `apps/whiteboard/src/features/settings/use-mcp-status.ts:90-97,149-182` | `checkStatus` closes the previous socket, but that socket's `onerror`/`onclose` closures still have `resolved=false`, so they can set `offline` after the new probe set `running`. StrictMode runs the mount effect twice in dev, which makes this likely | The MCP badge can show "Not running" while the bridge is up |
| 4 | `apps/whiteboard/src/features/settings/use-mcp-status.ts:222` | The permission-prompt probe hard-codes `http://127.0.0.1:8787/` and ignores `VITE_MCP_BRIDGE_URL` | A custom bridge URL never gets a prompt |
| 5 | `apps/whiteboard/src/features/settings/settings-page.tsx:206-225` + `use-mcp-status.ts:241-244` | **Start server** is offered on the hosted production site, where `/api/mcp/start` hits the Hosting SPA rewrite. The resulting `mcp.error` is never rendered by `SettingsPage` | The button silently fails in production. `error`, `managedByVite` and `permissionState` are returned but unused by the UI |
| 6 | `apps/whiteboard/src/lib/user-context.tsx:20-24,37-51,93` | `DEFAULT_USER` is a hard-coded real-looking name and email. It shows on `/settings` → Account in local-only mode (no Google profile) and after logout, despite the "synced from your Google account" text (`settings-page.tsx:315`) | Misleading identity in local mode; personal data embedded in source |
| 7 | `apps/whiteboard/src/lib/user-context.tsx:56` + `apps/whiteboard/src/components/share-modal.tsx:53` | The profile is seeded from the localStorage cache before the effect at `:59-73` replaces it. The share modal prefers `fullName` over `authUser.displayName` | After switching Google accounts in the same browser, the first render can show the previous account's name |
| 8 | `apps/whiteboard/src/lib/user-context.tsx:87-95` + `apps/whiteboard/src/app.tsx:29-35` | Logout does not clear `agentic-whiteboard:local-workspace` | A user who once chose local mode lands in the local workspace after logout instead of the sign-in screen (may be intended) |
| 9 | `apps/whiteboard/src/components/share-modal.tsx:50-51` | When `ownerId` is not passed, `resolvedOwnerId` falls back to the current user's uid, so `isCurrentOwner` becomes true | A non-owner would be shown as "Owner (you)" if a caller omits `ownerId` |
| 10 | `apps/whiteboard/src/components/share-modal.tsx:74-120` | The load effect intentionally omits `scene`, `boardName` and the `resolvedOwner*` values from its dependencies, and cleans up `copyTimeoutRef` only on the network path | The share config can be seeded with stale owner or scene data; the copy timer can outlive an early-return open |
| 11 | `apps/whiteboard/src/lib/chunk-recovery.ts:7` | Any `.excalidraw` element suppresses auto-reload, including `routes/presentation.tsx:317,409` (presentation hosts carry the class) and the rail at `board-sidebar.tsx:73` | Presentation viewers never get auto-recovery, though there is no unsaved drawing to protect |
| 12 | `apps/whiteboard/src/features/fonts/font-loading-feedback.tsx:12-18` | A MutationObserver on `document.body` (subtree) runs `querySelector('.properties-content:has(.fonts)')` on every DOM mutation for the app's lifetime | Steady CPU cost during canvas editing, which mutates the DOM heavily |
| 13 | `apps/whiteboard/src/main.tsx:7,13` + `apps/whiteboard/src/features/fonts/whiteboard-fonts.ts:1` | Boot statically imports `@excalidraw/excalidraw` (for `registerCustomFonts`), and `font-loading.ts:1` does the same | Excalidraw lands in the entry chunk, which reduces the benefit of lazy-loading `BoardEditor` |
| 14 | `apps/whiteboard/src/components/sync-status-dropdown.tsx:287` | The spinner class is applied only for `Saving`, but `Loading board` also uses `Loader2` | A static spinner icon for "Loading board" |

### Dev tooling and configuration

| # | Location | Issue | Why it matters |
|---|---|---|---|
| 15 | `apps/whiteboard/vite.config.ts:35-89` | The `/api/mcp/start` and `/api/mcp/stop` POSTs are unauthenticated "simple" requests; any web page open in the browser could fire them at `127.0.0.1:5173` | Cross-site requests can start or stop the local MCP process (dev only, low severity) |
| 16 | `apps/whiteboard/vite.config.ts:28-30` | `process.on('exit'/'SIGINT'/'SIGTERM')` is registered each time the plugin factory runs (every config reload) | Listener accumulation and a possible `MaxListenersExceededWarning` in long dev sessions |
| 17 | `apps/whiteboard/vite.config.js` (generated) + `apps/whiteboard/tsconfig.node.json` | The committed build artifact shadows `vite.config.ts` | Editing the `.ts` without `tsc -b` has no effect; the two files can drift silently |
| 18 | `apps/whiteboard/src/vite-env.d.ts:3-15` | Missing `VITE_FIREBASE_SYNC_ACCESS_FUNCTION_REGION`, `VITE_MCP_BRIDGE_URL` and the four `*_EMULATOR_PORT` vars | Type-checking does not catch typos in those names (Vite's index signature accepts any key) |
| 19 | `apps/whiteboard/src/lib/firebase.ts:63-68` | The App Check debug token is enabled on any localhost origin, including production bundles served locally (`vite preview`, e2e) | Expected for tests, but it means a production build on localhost bypasses real attestation |
| 20 | `apps/whiteboard/src/router.tsx:51-65` | No `notFoundComponent`; the presentation Suspense fallback (`:45`) is a bare `<div>` instead of `WorkspaceLoading` | Unstyled 404 and loading states |
| 21 | `apps/whiteboard/src/router.tsx:53` | `defaultPreload: 'intent'` with no loaders and React-`lazy` components | Hover-preload likely does nothing for the board chunk (behavior not verified) |

### Dead code

| # | Location | Issue |
|---|---|---|
| 22 | `apps/whiteboard/src/lib/firebase.ts:164-166` (`getFirebaseAppCheck`), `apps/whiteboard/src/lib/user-context.tsx:75-85` (`updateUser`) | Exported but unused anywhere in `apps/whiteboard/src` |
| 23 | `apps/whiteboard/src/styles.css:248-316` (`.sync-status-pill*`, `.sync-status-icon--local`) | No TSX uses these classes; the header now uses `.header-info-trigger` |
| 24 | `apps/whiteboard/src/lib/theme-context.tsx:51-55`, `apps/whiteboard/index.html:45-49` | The `.dark` class is set on `<html>`, but `styles.css` styles only `[data-theme='dark']` |
| 25 | `apps/whiteboard/src/components/board-info-dropdown.tsx:18-57` vs `apps/whiteboard/src/components/sync-status-dropdown.tsx:127-166` | `formatBytes` and `formatTimestamp` are duplicated verbatim, and so is the details list. Both triggers use `data-testid="board-info-open"` |
| 26 | `apps/whiteboard/src/lib/utils.ts:4` + `apps/whiteboard/package.json:29` | `tailwind-merge` is used although the project has no Tailwind; it only does `clsx` work here |
| 27 | `apps/whiteboard/src/app.tsx:45,61`, `apps/whiteboard/src/lib/user-context.tsx:60` | `user.isAnonymous` checks are redundant because `AuthProvider` never stores anonymous users (except the DEV e2e override) |

### Docs that disagree with the code

| # | Location | Issue |
|---|---|---|
| 28 | `apps/whiteboard/.env.example` (App Check comment) vs `apps/whiteboard/src/lib/firebase.ts:79` | The env comment says "reCAPTCHA v3", but the code uses `ReCaptchaEnterpriseProvider`. A v3 key would fail token minting |
| 29 | `README.md` "Run it" and "Configure an agent" | The README says the agent client owns the MCP process and opening `http://127.0.0.1:5173/` shows the canvas. The code instead first shows a sign-in screen (unless local mode was chosen), and Settings can spawn its own MCP process through Vite, which may compete for port 8787 with an agent-launched one |
| 30 | `docs/research/excalidraw-sidebar-customization-2026-10-08.md` | The research doc says "No production fix was applied" for the `withInternalFallback` duplicate-sidebar bug. The current dependency patch now modifies `withInternalFallback` (`patches/@excalidraw__excalidraw@0.18.1.patch`, around lines 123-136). The doc also recommends hiding Slides when a board has none, but the rail always shows it (`board-sidebar.tsx:76-90`) |
| 31 | `docs/features/deployment-chunk-recovery.md` | Consistent with the code: once per 60 s, sessionStorage guard, no reload over an editor, manual Reload fallback. The doc does not mention that presentation pages are also excluded (risk 11) |
