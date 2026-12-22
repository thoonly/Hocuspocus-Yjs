# Gap analysis: running core-workspace on this repo instead of Liveblocks

> **Internal / confidential.** Compares an internal CollabiQ library with an unreleased proof of concept.

**Question:** what must this repo (Hocuspocus + Yjs, `@collab-poc/sdk`) add so that core-workspace can stop using Liveblocks?
**Decision already made:** this SDK keeps its own API. core-workspace is adapted to call it. So this doc lists missing **capabilities**, not missing Liveblocks names.
**Status:** analysis only. Nothing here has been built.

Legend: ✅ have · 🟨 partial · ❌ missing · 🟢 verified in code · 🟡 inference or general knowledge · 🔴 gap or risk.

---

## 1. Summary

The core-workspace board can run on this stack, but not today. 🟢 core-workspace touches Liveblocks in about eight files, and the storage model it uses (one `LiveMap` of `LiveObject`s) already exists here with the same shape. What's missing is the room plumbing around it: change-level subscriptions, undo/redo, save status, reconnect and refusal signals, and presence limits big enough for its selections.

Three things need attention before anyone commits to the migration:

1. 🔴 **Presence cost.** Yjs sends a user's **whole** presence on every change. core-workspace puts up to ~390 KB of selection ids in presence and moves cursors ~30 times a second. That may be far more traffic than on Liveblocks. It has to be measured first ([risk R1](#r1-presence-cost-model)).
2. 🟢 **React 18 (resolved 2026-12-21).** core-workspace uses React `^18.2.0`; the SDK peer range is now `^18.2.0 || ^19.0.0`, checked on React 18.3.1 ([A15](#a-room-and-storage-phase-1)).
3. 🔴 **Comments are a separate product.** Threads, comments and their UI don't exist here at all. That's a full phase of work ([D](#d-comments-phase-4)), or Liveblocks stays for comments only.

| Phase | Scope | Size | What it unblocks in core-workspace |
|---|---|---|---|
| **1** Room and storage | Change-level subscriptions, `batch`, undo/redo, storage status, `reconnecting`, others events, refusals and `reconnect`, presence limits, `avatar`, presence throttle, React 18 | **M** (about 1–2 weeks 🟡) | `connect-to-room`, `room-health`, `write-budget`, `room-refusal`, `subrooms-connector`: the board works |
| **2** React and host parity | Suspense hooks, `useSelf(selector)`, undo hooks, shared socket for many subrooms, patch-based presence for large fields | **M** | `liveblocks-room-provider.config`, `WaitForConnectionSuspense`, presence bandwidth |
| **3** Server admin API | Room registry (accesses, metadata), REST to create/list/update/delete rooms, plain-JSON export, server-resolved permissions, migration tool | **M–L** | Preview "false backend", room list and permissions UI, data migration |
| **4** Comments | Threads and comments service, hooks, permissions, migration of threads | **L** | `comments/*`, `add-comment-box` |

Sizes are my estimates for planning conversations, not commitments. 🟡

---

## 2. Scope and sources

- **Spec:** "Liveblocks integration spec: core-workspace", Claude Doc rev 16 (2026-12-18), describing core-workspace `main` at `bb474b41`, Liveblocks 3.23.1.
- **Code checked:** core-workspace at `bb474b41` (local clone). Every "evidence" path below exists there, and I grepped each for the call it cites.
- **This repo:** branch `feature/provider-react`, working tree as of 2026-12-18.
- **Liveblocks behaviour** that isn't visible in core-workspace code comes from general knowledge and is tagged 🟡. Check it against Liveblocks' docs before relying on it.

Paths starting `src/` or `scripts/` are in core-workspace. Paths starting `sdk/` or `server/` are in this repo.

---

## 3. Gap tables

### A. Room and storage (phase 1)

| # | What core-workspace needs | Evidence (core-workspace) | Here today | Gap |
|---|---|---|---|---|
| A1 | **Change-level storage subscription** on one node, deep: `room.subscribe(liveMap, (updates) => …, { isDeep: true })`. Each update says which `LiveObject` changed and **which keys**, or which `LiveMap` keys were set or deleted | `src/lib/data/connect/connect-to-room.ts` (turns updates into `update`/`add`/`delete` packets) | ❌ only `room.subscribeStorage(cb)`: "something changed", with no detail (`sdk/src/room.ts`) | **Build** `room.subscribe(node, cb, { deep })` emitting `StorageUpdate[]` |
| A2 | Subscription on the **root**, to notice when another user seeds `meshList` after a read-only join | `connect-to-room.ts` (late attach) | ❌ | Same API as A1 |
| A3 | `room.batch(fn)`: several writes as one transaction | `connect-to-room.ts` (`modifier.batch`) | 🟨 `room.mutate(fn)` exists, but passes a context object and throws for viewers up front | **Build** `room.batch(fn)` |
| A4 | **Undo/redo** per room: `undo`, `redo`, `canUndo`, `canRedo`, `clear`, `pause`, `resume`. Only this user's changes; remote changes are not undone | `connect-to-room.ts` (`history: room.history`), `src/lib/data/store/history-manager.ts` | ❌ README lists undo/redo as "not built" | **Build** on `Y.UndoManager` |
| A5 | **Storage save status** `not-loaded` / `loading` / `synchronizing` / `synchronized`, readable now and as an event; a "wait until all writes are confirmed" promise | `connect-to-room.ts` (`whenStorageSynchronized`), `src/lib/data/store/room-health.ts`, `src/lib/data/store/write-budget.ts` | 🟨 only `useHocuspocusSyncStatus()` (React hook, two states). The provider does track unconfirmed changes (`unsyncedChanges`) | **Build** `getStorageStatus()`, `subscribeStorageStatus()`, `whenStorageSynchronized()` on the room |
| A6 | Connection status with a distinct **`reconnecting`**, emitted on every change | `room-health.ts` (counts reconnects in 30 s to detect loops) | 🟨 `connecting / connected / synced / disconnected / forbidden`. A dropped connection that's retrying shows as `disconnected` | **Add** `reconnecting`; keep `disconnected` for "stopped trying" |
| A7 | **Others events** typed `enter` / `leave` / `update` / `reset` | `write-budget.ts` (`events.others`; holds the rate 10 s after someone leaves) | 🟨 `subscribePresence(cb)`, untyped | **Build** `subscribeOthers(({ type, others }) => …)` |
| A8 | **Permanent refusal** of a room with a machine-readable reason; stop retrying; `room.reconnect()`; `client.getRoom(id)`. "Room full" is retried after 20–40 s | `src/lib/data/connect/room-refusal.ts` (codes 4005 room full, other 4000–4099 not retried), `src/lib/subroom/subrooms-connector.ts` | 🟨 `forbidden` status + `getAuthError()` free text. No reason codes, no `reconnect()`, no `getRoom()`, no room-full concept | **Build** `getRefusal()` / `subscribeRefusal()` with `reason` + `retryable`, `room.reconnect()`, `client.getRoom()`; optional server per-room connection limit |
| A9 | Enter and leave many rooms from one client; read storage, self, others; get and update presence | `subrooms-connector.ts`, `connect-to-room.ts` | ✅ `client.enterRoom` / `leave`, `room.getStorage()`, `getSelf().canWrite`, `getOthers()`, `getMyPresence()` / `updatePresence()` | None. Names differ (`getPresence` → `getMyPresence`) |
| A10 | `LiveMap` / `LiveObject`, including a **detached** placeholder `LiveMap` for read-only joins, `LiveObject.update` | `connect-to-room.ts` | ✅ (`sdk/src/live.ts`) | ⚠️ core-workspace reads data with **`.toJSON()`** and expects plain JSON. Here `toJSON()` returns typed JSON (`{ liveblocksType, data }`). The adapted code must use `toImmutable()` (see [section 6](#6-what-core-workspace-must-change)) |
| A11 | User info `{ name, color, avatar }` | `src/lib/data/types.ts` (`LBUserMeta`) | 🟨 `{ name, color }`, no avatar (`sdk/src/protocol.ts`) | **Add** optional `avatar` to the token, the server-stamped user and `UserInfo` |
| A12 | **Large presence**: selections up to 10,000 ids per room (≈ 390 KB), edit claims up to 50,000 ids; messages well past 1 MB | `src/lib/data/store/presence-api.ts` (`maxPresenceSelectionIds`, `maxPresenceEditIds`) | ❌ presence over **8 KiB** is stripped to identity only (`server/src/realtime.ts`, `LIMITS.maxAwarenessBytes`); WebSocket frames over **2 MiB** close the socket (`server/src/server.ts`, `maxPayload`) | **Make configurable** and raise defaults. See [R1](#r1-presence-cost-model) before choosing values |
| A13 | Client-side send throttle (`throttle: 32` ms) | `src/lib/liveblocks-room-provider.config.ts`, preview config | ❌ every presence change is sent at once | **Add** client `throttle` option for presence |
| A14 | Warn before closing a tab with unconfirmed writes (`preventUnsavedChanges`) | `src/preview/liveblocks-room-provider.config.ts` | ❌ | **Add** client option |
| A15 | **React 18** | core-workspace `package.json`: `react ^18.2.0` (dependency and peer) | 🟢 **Done (2026-12-21).** SDK peer is now `react ^18.2.0 \|\| ^19.0.0` (`sdk/package.json`). The SDK uses nothing React-19-specific (hooks are `useSyncExternalStore` etc.), and `@hocuspocus/provider-react` accepts `^18 \|\| ^19` | Checked on React 18.3.1: `npm run typecheck:react18` (SDK + demo) passes; the demo runs under `npm run dev:react18` (React 18 installed in `compat/react18`) |

### B. React and host integration (phase 2)

| # | What core-workspace needs | Evidence | Here today | Gap |
|---|---|---|---|---|
| B1 | **Suspense** room context: hooks that suspend until connected, so `useSelf()` never returns `null`; `ClientSideSuspense` | `src/lib/liveblocks-room-provider.config.ts` (injects `suspense`), `src/lib/data/wait-for-connection-suspense.tsx` | ❌ hooks return `null` until ready | Add suspense variants, **or** adapt core-workspace to null checks (cheaper if few call sites) |
| B2 | `useSelf(selector, isEqual)`, `useSyncStatus`, `useClient` | `liveblocks-room-provider.config.ts`, `src/lib/subroom/tooling/extra-populator.tsx` | 🟨 `useSelf()` without selector; sync status only via the Hocuspocus hook; no `useClient` | Small additions |
| B3 | Undo hooks for UI buttons | (host UI) | ❌ | `useUndo` / `useRedo` / `useCanUndo` / `useCanRedo` on top of A4 |
| B4 | Many rooms per tab (main board + every visible subroom) | `subrooms-connector.ts` | 🟨 works, but each room opens its **own WebSocket** (by design, so a rule-violation reset can drop one socket) | 🟡 Share one socket (`HocuspocusProviderWebsocket`) and keep per-room reset |
| B5 | Presence fields that stay cheap when large | see [R1](#r1-presence-cost-model) | ❌ | 🟡 Send selections / edits / gestures as patches on their own channel, or cap them in core-workspace |

### C. Server admin API (phase 3, replaces `@liveblocks/node`)

Used today by the preview's "false backend" (`src/preview/liveblocks-false-backend.ts`) and the migration script (`scripts/migrate-liveblocks.ts`). The production host's auth server isn't in core-workspace, so its exact needs are an [open question](#7-open-questions--decisions-needed).

| # | Liveblocks server API used | Here today | Gap |
|---|---|---|---|
| C1 | `identifyUser(userId, { userInfo })`: the token carries identity; **the server** decides room access | ❌ access is written into each token (`perms`) by `/api/auth` | Server-side permission resolution from a room registry |
| C2 | `getOrCreateRoom(id, { defaultAccesses, metadata })`, `updateRoom` (`usersAccesses`), `deleteRoom`, `getRooms` (paged) | ✅ rooms table + `/api/rooms` admin API behind `ADMIN_SECRET` (`server/src/rooms-db.ts`, `admin-api.ts`); identity tokens resolve access from it. No `groupsAccesses` | Ported from core-workspace `server/collab`; see README "Room registry and admin API" |
| C3 | `getStorageDocument(roomId, 'json')`: plain JSON, used by the room-list export and `roomJsonToTemplate` | 🟨 `GET /api/rooms/:room/storage` returns **typed** JSON only (`server/src/http.ts`) | Add a plain-JSON format option |
| C4 | Storage import during migration | ✅ `POST /api/rooms/:room/storage` (typed JSON, replaces whole storage) | Use it in a migration tool |
| C5 | Migration: rooms, permissions, metadata, storage, threads | ❌ | Tool that reads Liveblocks (secret key, server side) and writes here; threads wait for phase 4 |

### D. Comments (phase 4)

| # | What core-workspace needs | Evidence | Here today |
|---|---|---|---|
| D1 | Threads with comments, stored server side, per room | `src/lib/comments/comment-pins-renderer.tsx` (`useThreads`) | ❌ |
| D2 | Create, delete, edit metadata, resolve, unresolve | `liveblocks-room-provider.config.ts` (`useCreateThread`, `useDeleteThread`, `useEditThreadMetadata`, `useMarkThreadAsResolved/Unresolved`) | ❌ |
| D3 | A "comment" permission: may write threads, not storage | spec: Access control (`comment` level comes from the host's ceiling) | ❌ only `room:read` / `room:write` |
| D4 | Resolving user ids to name/avatar for the comment UI (`resolveUsers`) | `src/preview/liveblocks-room-provider.config.ts` | ❌ |
| D5 | Composer, thread and pin UI | `src/preview/canvas/add-comment-box.tsx` (`Composer`), `src/lib/comments/comment-pin-item.tsx` (`CommentPin`, `Thread`) from `@liveblocks/react-ui` | ❌ needs host-built components |

---

## 4. Risks

### R1. Presence cost model

🔴 **Likely the biggest technical risk.** Yjs awareness (this repo's presence channel) sends a user's **entire** presence state on every change 🟢 (that's how `y-protocols/awareness` encodes updates). Liveblocks, as far as I know, sends only the changed presence fields 🟡 (general knowledge).

core-workspace keeps cursor, viewport, `selections`, `edits` and `gestures` in one presence object, with selections up to ~390 KB. On this stack, every cursor move would also resend the selection list. At 30 updates/s with a 390 KB selection, that is roughly **12 MB/s per user** sent to the server and then to every other user. That's a worst case, but plausible during a large multi-select drag. 🟡

Before phase 2 is designed:
- Measure typical and worst-case presence sizes in real boards.
- Options: (a) core-workspace splits large fields from cursor updates and sends them less often; (b) this repo adds a patch-based presence channel over stateless messages for large fields; (c) both.

### R2. Write-budget defaults were measured on Liveblocks

🔴 `DEFAULT_WRITE_BUDGET` in `src/lib/data/store/write-budget.ts` (3,000 ops/s per room, 10,000-op backlog, 150–3,000 ops/s per client) came from stress runs against Liveblocks, and the code itself says the room total was measured on Liveblocks' legacy plan and is unverified on its current one 🟢. None of it transfers. The stress CLI (`scripts/liveblocks-stress/`) has to be pointed at this server and re-run before choosing defaults.

The failure modes the budget avoids also differ here: the message size limit is 2 MiB today (not Liveblocks' 32 MB), so a large offline backlog hits the "message too big" loop (close code 1009) **sooner** on this stack unless A12 raises it.

### R3. Room-full retry needs a limit to exist

🟡 core-workspace's room-full retry (close code 4005, 20–40 s backoff) only happens when a room has a connection limit. This server has none. Either add an optional `MAX_CONNECTIONS_PER_ROOM` (A8) or drop that path during adaptation.

Update: the server now has `MAX_CONNECTIONS_PER_ROOM` (default 0, no limit) and refuses with the auth-failure reason `room-full`, as core-workspace's local `server/collab` does. That is a reason string, not close code 4005. The SDK's retry for it is still to build.

### R4. Rule-violation reset swaps the document

🟡 This repo can reject a client's change and reset its room to a fresh `Y.Doc` (server-side rules, a feature Liveblocks doesn't have). React subtrees remount automatically, but non-React code like `connectToRoom` holds references to Live nodes and would need to resubscribe on `room.subscribeReset`. This only matters if server rules ever govern board storage. None are planned.

### R5. No `lostConnectionTimeout` equivalent

🟡 Here, others disappear when their socket closes, not after a configurable delay. The write budget's 10-second hold after someone leaves was sized for Liveblocks emptying `others` ~5 s after a drop (the spec already questions that). Re-check it after the switch.

### R6. Test fakes need new shapes

core-workspace's `makeFakeRoom` (`src/lib/data/connect/fake-room.test-helpers.ts`) fakes the Liveblocks `Room`. The narrow interfaces (`HealthRoom`, `BudgetRoom`, `RefusalClient`) keep the blast radius small, but every fake changes shape. Expect most of the ~400 integration-related test cases listed in the spec to need fixture updates, not logic changes. 🟡

---

## 5. Phase 1 proposed design

Proposal only. It keeps this SDK's style (`subscribeX` / `getX` methods on `Room`, `useSyncExternalStore`-friendly snapshots).

### 5.1 SDK

**`sdk/src/live.ts`**
- Internal `_yOf(live)` (the Yjs type behind an attached Live node, or `null` if detached) and `_wrapperOf(y)` (reuse the existing `wrappers` WeakMap).
- `StorageUpdate` type:
  - `{ type: "LiveObject", node, updates: { [key]: { type: "update" | "delete" } } }`
  - `{ type: "LiveMap", node, updates: { [key]: { type: "update" | "delete" } } }`
  - `{ type: "LiveList", node, updates: { type: "insert" | "delete", index }[] }`
- Built from Yjs events: `changes.keys` actions `add`/`update` → `update`, `delete` → `delete`; lists from `changes.delta`. The hidden `LiveMap` marker key is never reported.

**`sdk/src/room.ts`**
- `subscribe(node, cb, { deep? })`: `observe` or `observeDeep` on the node's Yjs type. One callback per transaction, for local and remote changes. Throws for a detached node.
- `batch(fn)`: `doc.transact(fn, this)`. Viewer writes still throw through the existing write guard.
- `history`: `Y.UndoManager` over the storage root, tracking only this room's own origin, `captureTimeout: 0` (one step per transaction).
  - `pause()` stops capturing and widens the capture window so later writes merge into one step; `resume()` closes the step.
  - Initial-storage seeding uses a separate origin, so it can't be undone.
  - Recreated and cleared on reset. Undo/redo throw `ReadOnlyError` for viewers.
  - `subscribeHistory(cb)` for `canUndo` / `canRedo` changes.
- `getStorageStatus()` / `subscribeStorageStatus(cb)` / `whenStorageSynchronized()`:
  - `not-loaded`: never synced, not connecting
  - `loading`: before first sync
  - `synchronizing`: `provider.hasUnsyncedChanges` 🟢 (Hocuspocus 4.11 provider exposes it and emits `unsyncedChanges`)
  - `synchronized`: otherwise
- Status gains `reconnecting` (was connected, socket down, retrying). `disconnected` then means "stopped trying" (refused or destroyed). **Breaking** for the demo and the [FE spec](frontend-react-integration.md); update both.
- `subscribeOthers(cb)`: diff `connectionId`s in the existing presence rebuild and emit `enter` / `leave` / `update`; `reset` on room reset and on disconnect.
- Refusals: `getRefusal()` → `{ reason, message, retryable } | null` where `reason` is `forbidden | token-invalid | token-expired | auth-endpoint | room-full`; `subscribeRefusal(cb)`. Only `room-full` is retryable. Non-retryable refusals stop reconnect attempts; `room.reconnect()` starts again. `forbidden` status and `getAuthError()` stay, for compatibility.
- Presence throttle: with `throttle > 0`, `updatePresence` merges patches and flushes once per interval. Use a timer, not `requestAnimationFrame`, which pauses in background tabs (the demo board already learned this).

**`sdk/src/client.ts`**: options `throttle?: number` (default 0, off) and `preventUnsavedChanges?: boolean`; method `getRoom(id)`.

**`sdk/src/protocol.ts`, `sdk/src/token.ts`**: `UserInfo.avatar?: string`; refusal reason adds `room-full`.

**`sdk/src/react.ts`**: `useStorageStatus()`. Everything else React waits for phase 2.

**`sdk/package.json`**: React peer `^18.2.0 || ^19.0.0`.

### 5.2 Server

- **`server/src/config.ts`** (and `server/.env.example`): `MAX_PRESENCE_BYTES`, `MAX_EVENT_BYTES` (16 KiB), `MAX_MESSAGE_BYTES`, `MAX_CONNECTIONS_PER_ROOM` (unset = unlimited). Proposed starting defaults: presence 1 MiB, message 32 MiB. Final values depend on [R1](#r1-presence-cost-model).
- **`server/src/server.ts`**: `maxPayload` from config.
- **`server/src/realtime.ts`**: limits from config in `sanitizeAwareness` and the event size check; refuse with `room-full` in `onAuthenticate` when the room's connection count reaches the limit; stamp `avatar` into the verified user.
- **`server/src/auth.ts`**: accept optional `info.avatar` (http/https URL, at most 2,048 characters); add `room-full` to the failure reasons.
- **`server/src/demo-users.ts`**: avatars for the demo users (optional).

### 5.3 Acceptance tests

Added to `server/test/e2e.test.ts`, using its existing `join` / `synced` / `waitFor` helpers:

- **Subscribe:** a remote `LiveObject.update` reports exactly the changed keys; `LiveMap` set and delete report `update` and `delete`; a root subscription fires when another client seeds a key; subscribing to a detached node throws.
- **Batch:** two writes in one `batch` produce one callback and one undo step.
- **History:** undo and redo a local change; a remote change is never undone; `pause`/`resume` groups many writes into one step; initial storage can't be undone; undo as a viewer throws.
- **Storage status:** `synchronizing` → `synchronized` after a write; `whenStorageSynchronized` resolves.
- **Status:** `reconnecting` after the server restarts, then `synced`.
- **Others events:** `enter` and `leave` as a second client joins and leaves.
- **Refusals:** `forbidden` (demo user `mallory`) is not retryable and stops; with `MAX_CONNECTIONS_PER_ROOM=1`, `room-full` is retryable and `reconnect()` succeeds after the first client leaves.
- **Limits:** a 300 KB presence reaches other clients; above the configured cap it's stripped.
- **Avatar:** round-trips to other clients; an invalid avatar URL makes the token invalid.
- **Throttle:** 10 quick `updatePresence` calls arrive as one update within the interval.
- **React 18:** the SDK typechecks and the demo runs against React 18.

---

## 6. What core-workspace must change

This work happens in core-workspace, after phase 1 lands here. The spec's "`connectToRoom` is the only code that reads or writes Storage" 🟢 keeps it contained.

| File | Change |
|---|---|
| `src/lib/data/connect/connect-to-room.ts` | Take this SDK's `Room`; `room.subscribe(liveMap, …, { deep: true })` maps directly. Replace every `.toJSON()` with `toImmutable()` (plain, frozen; a `LiveMap` becomes a `ReadonlyMap`, so `Object.values(map.toJSON())` → `[...map.toImmutable().values()]`). `getPresence` → `getMyPresence`; `events.storageStatus.subscribe` → `subscribeStorageStatus`; `subscribe('others')` → `subscribeOthers`. Resubscribe on `subscribeReset` (R4) |
| `src/lib/data/connect/room-refusal.ts` | Watch `room.subscribeRefusal` instead of `client.events.error` + close codes; `retryable` replaces the `code === 4005` check. Keep the 20–40 s backoff |
| `src/lib/data/store/room-health.ts` | `HealthRoom` adapter: `getStatus` / `subscribeStatus` (with `reconnecting`), `getStorageStatus` / `subscribeStorageStatus` |
| `src/lib/data/store/write-budget.ts` | `BudgetRoom` adapter (`subscribeOthers`, `subscribeStorageStatus`). Re-derive `DEFAULT_WRITE_BUDGET` (R2) |
| `src/lib/data/store/history-manager.ts` | No change if `modifier.history` keeps the same method names (phase 1 provides them) |
| `src/lib/subroom/subrooms-connector.ts` | `client.enterRoom(id, { initialPresence, initialStorage })` maps directly |
| `src/lib/liveblocks-room-provider.config.ts` | Inject this SDK's room context; handle B1 (suspense) one way or the other. Comment hooks stay on Liveblocks until phase 4, or are stubbed |
| `src/lib/data/types.ts` | `LBUserMeta` → this SDK's user type (with `avatar`); presence and storage generics move to `createRoomContext<Presence, Storage, Events>` |
| `src/preview/*` | Point the preview at this server; replace the false backend with phase 3's admin API (or the demo `/api/auth` for local use) |
| Test fakes (`fake-room.test-helpers.ts` and the narrow fakes) | New shapes (R6) |
| `scripts/liveblocks-stress/` | Retarget at this server (R2) |
| Rollout | 🟡 Add a third `storageMode` (core-workspace already switches between `'in-memory'` and `'liveblocks'`), so both backends can run side by side during migration |

---

## 7. Open questions / decisions needed

1. **Who adapts core-workspace, and when?** It's a separate repo and team. Does it keep Liveblocks behind a `storageMode` switch during the migration?
2. **Presence budget.** What selection and edit sizes are realistic in production boards? R1's measurement decides phase 2's design and the default caps.
3. **Per-room connection limit.** Do we want one in production (R3)? If not, core-workspace's room-full path can be removed.
4. **Comments.** Build phase 4, or keep Liveblocks Comments next to this backend? A mixed setup means two auth flows and two vendors.
5. **Production auth and room admin.** Which CollabiQ service hosts the token endpoint and the room registry (phase 3)? The spec flags that the preview ships the Liveblocks secret key in its bundle; the replacement must keep the admin secret server-side only.
6. **Undo scope.** Liveblocks history covers storage only. Is that enough, or must undo also cover rich text (currently stored whole, not as Yjs text)?
