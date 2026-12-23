# Frontend integration spec: React + collab SDK

> **Internal / confidential.** Describes an unreleased CollabiQ proof of concept. Don't share outside the company.

**Audience:** CollabiQ frontend engineers wiring realtime collaboration into the Cognitive Workplace app.
**SDK:** `@collab-poc/sdk` (this repo, [`sdk/`](../sdk/)), on Hocuspocus 4.11 + Yjs 13.6, React 18.2+ or 19.
**Status:** proof of concept. The API is stable enough to build against, but see [Open questions](#11-open-questions--decisions-needed) before planning production work.

Legend used below: 🟢 verified in code or tests · 🟡 inference, not tested · 🔴 gap or proposal.

---

## 1. Summary

You get a Liveblocks-style React API on top of an open-source realtime server:

- **Rooms.** One `<RoomProvider id="…">` per collaborative space. Everything below it shares one live document.
- **Presence.** Who's here, their cursor, their selection: `useOthers`, `useSelf`, `useUpdateMyPresence`.
- **Storage.** Shared, conflict-free data as `LiveObject` / `LiveList` / `LiveMap`. Read with `useStorage(selector)`, write with `useMutation`.
- **Events and commands.** Fire-and-forget broadcasts (`useBroadcastEvent`), and server-checked actions such as approvals (`useCommand`).
- **Escape hatch.** The raw Yjs document and Hocuspocus provider, for editors like Tiptap.

The smallest working integration:

```tsx
// collab.ts
import { LiveObject, createClient } from "@collab-poc/sdk";
import { createRoomContext } from "@collab-poc/sdk/react";

type Presence = { cursor: { x: number; y: number } | null };
type Storage = { doc: LiveObject<{ title: string }> };

const client = createClient({
  url: "wss://collab.example.internal",
  authEndpoint: async (room) => {
    const res = await fetch("/api/collab/auth", { method: "POST", body: JSON.stringify({ room }) });
    if (!res.ok) throw new Error((await res.json()).error ?? `Auth failed (${res.status})`);
    return res.json(); // { token }
  },
});

export const { RoomProvider, useStorage, useMutation, useOthers, useUpdateMyPresence } =
  createRoomContext<Presence, Storage>(client);
```

```tsx
// Page.tsx
<RoomProvider
  id="ws-123"
  initialPresence={{ cursor: null }}
  initialStorage={() => ({ doc: new LiveObject({ title: "Untitled" }) })}
  fallback={<Spinner />}
>
  <Title />
</RoomProvider>

function Title() {
  const title = useStorage((root) => root.doc.title);          // null until synced
  const setTitle = useMutation(({ storage }, v: string) => storage.get("doc").set("title", v), []);
  const others = useOthers();
  if (title === null) return <Spinner />;
  return <><input value={title} onChange={(e) => setTitle(e.target.value)} /> {others.length} here</>;
}
```

---

## 2. Prerequisites and installation

| Requirement | Value | Source |
|---|---|---|
| React | `^18.2.0 \|\| ^19.0.0` (peer dependency; React 18 checked with `npm run typecheck:react18` / `dev:react18`) | [`sdk/package.json`](../sdk/package.json) |
| Runtime deps | `yjs` ^13.6, `@hocuspocus/provider` ^4.11, `@hocuspocus/provider-react` ^4.11 | same |
| Rich text (optional) | Tiptap 3 + `@tiptap/extension-collaboration` + `-caret` | [`demo/package.json`](../demo/package.json) |
| Browser | Global `WebSocket` (all modern browsers) | [`sdk/src/client.ts`](../sdk/src/client.ts) |

**How to consume the package.** 🔴 Today `@collab-poc/sdk` is `"private": true` and its entry points are raw TypeScript (`"main": "src/index.ts"`). It is not published anywhere. Until that's decided ([open question 1](#11-open-questions--decisions-needed)) the options are:

- Add it as a workspace package in the frontend monorepo (what [`demo/`](../demo/) does: `"@collab-poc/sdk": "*"`). Vite handles the `.ts` entry as is.
- Next.js would also need `transpilePackages: ["@collab-poc/sdk"]` 🟡 (general knowledge, not tried here).

Two import paths:

```ts
import { createClient, LiveObject, LiveList, LiveMap, shallow, CommandError, ReadOnlyError } from "@collab-poc/sdk";
import { createRoomContext, useHocuspocusProvider } from "@collab-poc/sdk/react";
```

**Load Yjs exactly once.** 🟢 Two copies of `yjs` in a bundle break its internal type checks. In Vite, copy the dedupe from [`demo/vite.config.ts`](../demo/vite.config.ts):

```ts
resolve: { dedupe: ["yjs", "react", "react-dom"] },
```

Also make sure your app imports `@hocuspocus/provider-react` from the same installed copy as the SDK. The SDK fills that package's React context, so a second copy would leave its hooks empty.

---

## 3. How the pieces fit

```text
 your app                               your backend                 collab server (Hocuspocus)
 ─────────                              ────────────                 ─────────────────────────
 createClient({ url, authEndpoint }) ──► POST /…/auth {room}  ──►    (shares signing secret)
        │                                 returns { token }  (JWT)
 createRoomContext<P,S,E>(client)                                     
        │                                                             
 <RoomProvider id> ──── WebSocket + token ─────────────────────────► verifies token, room scope,
        │                                                            read vs write, stamps identity,
   hooks: useStorage, useOthers, useMutation, useCommand …           applies rules, persists
```

- **One client per app**, created at module scope. It reuses a connection when two `<RoomProvider>`s use the same room id.
- **One `createRoomContext` per data model.** The demo has two (the project page and the whiteboard), sharing one client. Each returns its own set of typed hooks.
- **`<RoomProvider>`** opens the room on mount and leaves it on unmount or when `id` changes.

### Connection status

`useStatus()` returns one of these ([`sdk/src/room.ts`](../sdk/src/room.ts) `getStatus`):

| Status | Meaning | What the UI should do |
|---|---|---|
| `connecting` | Opening the socket or waiting for the token | Show a quiet "connecting" state |
| `connected` | Authenticated, still syncing | Keep showing loading for storage |
| `synced` | Authenticated and storage is in sync | Normal |
| `reconnecting` | Was connected, socket dropped; the provider reconnects by itself and fetches a new token | Show "offline, reconnecting" |
| `disconnected` | Not connected and never was | Show "offline" |
| `forbidden` | Auth endpoint threw, or the server refused the token | Show an access-denied state with `useRoom().getAuthError()` |

Storage hooks return data once the room has synced **once**. 🟢 After that they keep returning data during later disconnects (`isStorageReady` stays true until a reset).

---

## 4. Setup, step by step

### 4.1 Define your types

Generic order is `<Presence, Storage, Events>`, the same as Liveblocks.

```ts
import type { LiveList, LiveMap, LiveObject } from "@collab-poc/sdk";

/** Per-user, ephemeral, not saved. Keep it small (max 8 KiB per user). */
export type Presence = {
  cursor: { x: number; y: number } | null;
  selection: string | null;
};

/** Saved, shared. The root is always a LiveObject with these keys. */
export type Storage = {
  title: string;
  items: LiveMap<string, LiveObject<ItemData>>;
};

/** Fire-and-forget messages. Must be JSON. Max 16 KiB each. */
export type Events = { type: "reaction"; emoji: string };
```

🔴 **This is not a Workstream/Node schema.** The shape of Workstream, Node, gate and approval data in storage hasn't been defined. Don't build on the placeholders above as if it were; see [open question 3](#11-open-questions--decisions-needed).

Storage rules worth knowing when you design types:

- Values must be JSON or Live structures. `undefined`, `NaN`, `Date`, class instances and functions are refused before anything is written 🟢. Store dates as ISO strings or numbers.
- A plain JSON value (string, object, array) is **replaced whole** on every write. If two people may edit different parts of something at once, make it a `LiveObject` (per-field merge), `LiveList` or `LiveMap`.
- Same field, same moment: last writer wins (LWW). Text typed by two people into the same plain string field isn't merged character by character. Use Tiptap for that ([recipe 6.6](#66-rich-text-tiptap)).

### 4.2 Create the client

```ts
export const client = createClient({
  url: import.meta.env.VITE_COLLAB_WS_URL,         // ws://… locally, wss://… behind HTTPS
  authEndpoint: async (room) => {
    const res = await fetch(`${import.meta.env.VITE_COLLAB_HTTP_URL}/api/auth`, {
      method: "POST",
      credentials: "include",                       // send your session cookie
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ room }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body.error ?? `Auth endpoint answered ${res.status}`);
    }
    return (await res.json()) as { token: string };
  },
});
```

- `authEndpoint` runs on **every** connect and reconnect, so tokens stay fresh. Don't cache tokens yourself.
- Throwing puts the room into `forbidden`, and your error message comes back from `room.getAuthError()` 🟢.

### 4.3 The auth contract your backend must meet

The token endpoint lives on **your** backend, not in the frontend. It checks the real user session and signs a short-lived token for one room.

**Request:** `POST` with JSON `{ "room": "<room id>" }`. Room ids must match `^[\w:.-]{1,128}$` 🟢 ([`server/src/http.ts`](../server/src/http.ts)).

**Response:** `200 { "token": "<JWT>" }`, or a 4xx with `{ "error": "<message>" }`.

**Token (JSON Web Token, JWT)** 🟢 ([`server/src/auth.ts`](../server/src/auth.ts) `issueToken` / `verifyToken`):

| Claim | Type | Notes |
|---|---|---|
| `alg` (header) | `HS256` | Shared secret with the collab server (`AUTH_SECRET`) |
| `iss` | string | Must equal the server's configured issuer |
| `sub` | string | User id. Shown to others as `user.id`. Must be in the collab server's `users` table, or the connection is refused as `forbidden` |
| `info` | `{ name: string, color: "#rrggbb" }` | Display name and colour. Colour must be 6-digit hex or the token is refused |
| `perms` | `{ "<room or prefix-*>": ["room:read"] \| ["room:write"] }` | Scope the token to the requested room |
| `roles` | `string[]` | Up to 8, each `^[a-z][a-z0-9-]{0,31}$`, e.g. `"approver"`. Used by server rules |
| `exp` | number | Demo uses 1 hour. Access changes apply at the next reconnect |

🔴 **The demo endpoint is fake.** `POST /api/auth` on the collab server trusts a `user` field in the body and looks it up in the SQLite `users` table ([`server/src/users-db.ts`](../server/src/users-db.ts)). It's there for local testing only. Production needs a real endpoint backed by the CollabiQ session; see [open question 2](#11-open-questions--decisions-needed).

### 4.4 Create the room context and export the hooks

Do this once per data model, in one module, and import hooks only from there. That keeps the generics in one place.

```ts
export const {
  RoomProvider,
  useRoom, useStatus,
  useSelf, useOthers, useMyPresence, useUpdateMyPresence,
  useStorage, useStorageArray, useStorageMap, useMutation,
  useBroadcastEvent, useEventListener,
  useCommand, useRejectionListener,
} = createRoomContext<Presence, Storage, Events>(client);
```

### 4.5 Mount `<RoomProvider>`

```tsx
<ToastProvider>                                   {/* app state lives OUTSIDE the room */}
  <RoomProvider
    id={roomId}
    initialPresence={{ cursor: null, selection: null }}
    initialStorage={() => ({ title: "Untitled", items: new LiveMap() })}
    fallback={<Spinner />}
  >
    <Workspace />
  </RoomProvider>
</ToastProvider>
```

| Prop | Required | Behaviour |
|---|---|---|
| `id` | yes | Room id. Changing it leaves the old room and enters the new one |
| `initialPresence` | yes | Read once, on enter |
| `initialStorage` | no | Fills only keys **missing** after the first sync, and only if this user can write. Never overwrites 🟢. Pass a function so each call builds fresh Live structures |
| `fallback` | no | Rendered for one tick until the room object exists. It is **not** a "storage loaded" state: handle `null` from storage hooks too |

**Keep app state outside `<RoomProvider>`.** If the server rejects one of this client's changes, the room resets and **everything under the provider remounts** 🟢. Local state there is lost: form drafts, open dialogs, toasts, scroll positions. Keep anything that must survive in a parent, a store (Zustand, Redux), or the URL.

---

## 5. API reference

All hooks must be called under `<RoomProvider>`; otherwise they throw `"Room hooks must be used inside <RoomProvider>"`. Source: [`sdk/src/react.ts`](../sdk/src/react.ts).

### 5.1 Room and status

| Hook | Returns | Notes |
|---|---|---|
| `useRoom()` | `Room<P, S, E>` | The underlying room. See [5.7](#57-room-escape-hatches) |
| `useStatus()` | `"connecting" \| "connected" \| "synced" \| "disconnected" \| "reconnecting" \| "forbidden"` | Re-renders on status change |

### 5.2 Presence

| Hook | Returns | Notes |
|---|---|---|
| `useSelf()` | `Self<P> \| null` | `{ connectionId, id, info: { name, color }, presence, canWrite, roles }`. `null` until the token arrives |
| `useOthers()` | `readonly Other<P>[]` | `{ connectionId, id, info, presence, canWrite }` per other **connection**, sorted by `connectionId`. Lists only users whose identity the server has stamped 🟢 |
| `useMyPresence()` | `[P, (patch: Partial<P>) => void]` | Available before the token arrives, unlike `useSelf` |
| `useUpdateMyPresence()` | `(patch: Partial<P>) => void` | Shallow-merges the patch. Doesn't re-render the caller |

- One person in two tabs appears twice in `useOthers()` with the same `id` and different `connectionId`s. Group by `id` for avatar stacks.
- `roles` is read from the token **without verification**. Use it to show or hide UI only; the server enforces roles itself.
- `useOthers()` re-renders on any presence change from anyone (cursor moves included). Put cursor rendering in its own small component.

### 5.3 Storage

| Hook | Returns | Notes |
|---|---|---|
| `useStorage(selector, isEqual?)` | `T \| null` | `selector(root)` gets a frozen, read-only snapshot. `null` until first sync. Re-renders only when the selected value changes (`Object.is` by default) |
| `useMutation(fn, deps)` | `(...args) => R` | Runs `fn(ctx, ...args)` as **one** Yjs transaction (one network message). `deps` work like `useCallback` |
| `useStorageArray<T>(name)` | `T[] \| null` | Lower level: a top-level `Y.Array` as plain JSON. Re-renders on any change to it |
| `useStorageMap<T>(name)` | `Record<string, T> \| null` | Lower level: a top-level `Y.Map` as a plain object |

**Snapshot shapes** from `useStorage` (`ToImmutable<T>`):

| In storage | In the snapshot |
|---|---|
| `LiveObject<O>` | read-only plain object |
| `LiveList<T>` | `readonly T[]` |
| `LiveMap<K, V>` | `ReadonlyMap<K, V>` (use `.get`, `.keys()`, `.entries()`, not `[key]`) |
| JSON value | the value itself |

Unchanged subtrees keep the same object identity between changes 🟢, so `React.memo` on item components and narrow selectors avoid re-renders. If a selector builds a **new** array or object every time, pass `shallow`:

```ts
import { shallow } from "@collab-poc/sdk";
const starredIds = useStorage((root) => [...root.project.starredBy.keys()], shallow);
```

**Mutation context** (`ctx` in `useMutation`):

| Field | Type | Notes |
|---|---|---|
| `storage` | `LiveObject<S>` | The root. Throws `"Storage has not loaded yet"` before first sync |
| `self` | `Self<P> \| null` | Current user |
| `setMyPresence(patch)` | function | Update presence inside the same callback |
| `doc` | `Y.Doc` | Raw Yjs document |
| `getArray(name)` / `getMap(name)` | `Y.Array` / `Y.Map` | Top-level raw Yjs types (used by the to-do example) |

`useMutation` throws `ReadOnlyError` for viewers before writing anything 🟢. Disable write controls with `useSelf()?.canWrite` rather than relying on the throw.

### 5.4 Live structures

Source: [`sdk/src/live.ts`](../sdk/src/live.ts). Create with `new`, insert into storage inside a mutation. A structure can be inserted only **once**; use `.clone()` to put a copy elsewhere.

| Class | Methods |
|---|---|
| `LiveObject<O>` | `get(key)`, `set(key, value)` (`undefined` deletes), `delete(key)`, `update(patch)`, `toObject()`, `toImmutable()`, `clone()` |
| `LiveList<T>` | `length`, `get(i)`, `push(item)`, `insert(item, i)`, `delete(i)`, `set(i, item)`, `move(from, to)`, `clear()`, `toArray()`, `forEach`, `map`, `filter`, `find`, `findIndex`, `some`, `every`, `indexOf`, `toImmutable()`, `clone()` |
| `LiveMap<K, V>` | `get(k)`, `set(k, v)`, `delete(k)`, `has(k)`, `size`, `keys()`, `values()`, `entries()`, `forEach`, `toImmutable()`, `clone()` |

| Structure | Concurrent behaviour |
|---|---|
| `LiveObject` | Per key, last writer wins. Edits to different keys both survive 🟢 |
| `LiveList` | Concurrent inserts all survive, same order for everyone 🟢 |
| `LiveMap` | Per key, last writer wins |

Helpers: `shallow` (equality for selectors), `toPlainLson` / `fromPlainLson` (Liveblocks' typed JSON format, for export/import).

### 5.5 Events and commands

| Hook | Returns | Notes |
|---|---|---|
| `useBroadcastEvent()` | `(event: E) => void` | Sends to everyone **else**. Silently dropped while not connected. Max 16 KiB |
| `useEventListener(fn)` | — | `fn({ user, event })`. `user` is the server-verified sender. You never receive your own events |
| `useCommand()` | `(name: string, args?: Json) => Promise<void>` | Asks the server to run a named action. Resolves on success; rejects with `CommandError` (server's message) when refused, not connected, after 10 s without an answer, or if the room resets |
| `useRejectionListener(fn)` | — | `fn({ reason })` after the server rejected one of this client's direct writes. By then the room has already reset to the server's state |

Commands don't return data. Their effect arrives through normal storage sync.

### 5.6 Errors

| Error | When | Handle by |
|---|---|---|
| `ReadOnlyError` | A viewer calls a mutation or writes to a Live structure | Disable controls using `canWrite` |
| `CommandError` | Command refused, timed out, not connected, or the room reset/closed | `catch` and show `err.message` |
| `Error("Storage has not loaded yet")` | `ctx.storage` read before first sync | Don't offer write actions until storage hooks return non-`null` |
| `forbidden` status | Auth endpoint threw or token refused | Access-denied UI with `room.getAuthError()` |

### 5.7 Room escape hatches

From `useRoom()`:

| Member | Use |
|---|---|
| `room.id` | The room id |
| `room.canWrite` | `false` for viewers and until authenticated |
| `room.getAuthError()` | Reason text when status is `forbidden` |
| `room.doc` | Raw `Y.Doc`. **Replaced on reset.** Read it during render, never cache it in a ref or module |
| `room.provider` | Raw `HocuspocusProvider`. Also replaced on reset |

### 5.8 Re-exported `@hocuspocus/provider-react` hooks

`<RoomProvider>` also fills the official Hocuspocus React context, so these work anywhere under it. Import them from `@collab-poc/sdk/react`:

`useHocuspocusProvider`, `useHocuspocusSyncStatus` (`"syncing"` while local edits are unacknowledged; useful for a "Saving…" badge), `useHocuspocusConnectionStatus`, `useHocuspocusEvent`, `useHocuspocusAwareness`.

- Prefer `useOthers` over `useHocuspocusAwareness`: the latter returns raw awareness states, including ones the server hasn't stamped with a verified identity.
- **Don't nest `<HocuspocusRoom>` inside `<RoomProvider>`.** It would create its own provider outside the SDK's auth and reset handling.

---

## 6. Recipes

Each recipe is taken from the working demo; follow the link for the full component.

### 6.1 Read and write a LiveObject

From [`demo/src/components/ProjectCard.tsx`](../demo/src/components/ProjectCard.tsx).

```tsx
const name  = useStorage((root) => root.project.name);
const tags  = useStorage((root) => root.project.tags);           // readonly string[]
const canWrite = useSelf()?.canWrite ?? false;

const setName = useMutation(({ storage }, v: string) => storage.get("project").set("name", v), []);
const addTag  = useMutation(({ storage }, v: string) => {
  const list = storage.get("project").get("tags");
  if (!list.some((t) => t === v)) list.push(v);
}, []);

if (name === null || tags === null) return <Spinner />;
return <input value={name} onChange={(e) => setName(e.target.value)} disabled={!canWrite} />;
```

### 6.2 A collection of entities (`LiveMap` of `LiveObject`s)

From the whiteboard: [`demo/src/canvas/collab.ts`](../demo/src/canvas/collab.ts), [`demo/src/canvas/Board.tsx`](../demo/src/canvas/Board.tsx). Each entity is its own `LiveObject`, so one person moving a card while another edits its text keeps both changes.

```tsx
type Storage = { meshList: LiveMap<string, LiveObject<EntityData>> };

const items = useStorage((root) => root.meshList);               // ReadonlyMap<string, Entity>
const ordered = useMemo(
  () => (items ? [...items.entries()].sort((a, b) => a[1].order - b[1].order) : []),
  [items],
);

const createItem = useMutation(({ storage }, data: EntityData) =>
  storage.get("meshList").set(data.id, new LiveObject(data)), []);
const patchItem  = useMutation(({ storage }, id: string, patch: Partial<EntityData>) =>
  storage.get("meshList").get(id)?.update(patch), []);
const deleteItem = useMutation(({ storage }, id: string) => storage.get("meshList").delete(id), []);
```

Render items with `React.memo`: unchanged entities keep their identity, so only edited ones re-render.

### 6.3 Presence: cursors and selection

From [`demo/src/canvas/Board.tsx`](../demo/src/canvas/Board.tsx) and [`demo/src/components/Cursors.tsx`](../demo/src/components/Cursors.tsx).

- Send positions in **shared coordinates**, not screen pixels. The canvas uses world units; the page demo uses fractions of an element marked `data-cursor-anchor`. Each viewer then maps them onto their own zoom, scroll and window size.
- **Throttle** pointer updates. The board batches presence patches and sends at most one per ~30 ms with `setTimeout` (not `requestAnimationFrame`, which pauses in background tabs and would delay clearing a cursor).
- Set `cursor: null` on `pointerleave` so others' views drop it.

```tsx
const updatePresence = useUpdateMyPresence();
const others = useOthers();
// sendPresence: a ~30 ms throttle around updatePresence (copy it from Board.tsx)

<svg onPointerMove={(e) => sendPresence({ cursor: toWorld(e) })}
     onPointerLeave={() => sendPresence({ cursor: null })}>
  {others.map((o) => o.presence.cursor && (
    <Cursor key={o.connectionId} at={o.presence.cursor} name={o.info.name} color={o.info.color} />
  ))}
</svg>
```

### 6.4 Broadcast events (reactions, pings)

From [`demo/src/components/Reactions.tsx`](../demo/src/components/Reactions.tsx). The server doesn't echo your own events back, so show them locally.

```tsx
const broadcast = useBroadcastEvent();
useEventListener(({ user, event }) => {
  if (event.type === "reaction") show(event.emoji, user.name);
});

<button onClick={() => { broadcast({ type: "reaction", emoji: "🎉" }); show("🎉", "You"); }}>🎉</button>
```

Events aren't stored or replayed. Anyone who joins later, or was offline, misses them. Use storage for anything that must persist.

### 6.5 Governed data and approval gates

From [`demo/src/components/Todos.tsx`](../demo/src/components/Todos.tsx). This is the pattern for human approval gates.

- **Ordinary fields** (text, done) are edited directly with `useMutation`.
- **Server-owned fields** (status, approvedBy, approvedAt) change **only** through commands. The server checks role and state, makes the change itself, and stamps the approver from the verified token.

```tsx
const self = useSelf();
const isApprover = self?.roles.includes("approver") ?? false;   // UI hint only
const command = useCommand();

const approve = (id: string) =>
  command("approve", { id }).catch((err: Error) => toast(err.message, "error"));

{t.status === "pending" && isApprover && <button onClick={() => approve(t.id)}>Approve</button>}
```

A direct write to a server-owned field is rejected and resets the room ([6.8](#68-handling-rejections)). A normal UI never does this; if you see rejections in production, it's a bug in the frontend or in the rules.

🔴 Rules exist only for the demo `todos` array in `demo-*` rooms ([`server/src/rules/`](../server/src/rules/)). Governed Workstream/Node fields need new server rules and commands before the frontend can rely on them ([open question 4](#11-open-questions--decisions-needed)).

### 6.6 Rich text (Tiptap)

From [`demo/src/components/NotesEditor.tsx`](../demo/src/components/NotesEditor.tsx). Tiptap runs on the room's own Yjs document, so text merges character by character with remote carets.

```tsx
export function NotesEditor() {
  const self = useSelf();
  if (!self) return <Spinner />;                    // wait for name/colour for the caret
  return <Editor name={self.info.name} color={self.info.color} canWrite={self.canWrite} />;
}

function Editor({ name, color, canWrite }: { name: string; color: string; canWrite: boolean }) {
  const provider = useHocuspocusProvider();
  const editor = useEditor({
    extensions: [
      StarterKit.configure({ undoRedo: false }),     // Yjs handles undo
      Collaboration.configure({ document: provider.document, field: "notes" }),
      CollaborationCaret.configure({ provider, user: { name, color } }),
    ],
    editable: canWrite,
    immediatelyRender: false,                       // avoid awareness writes during render
  }, [provider, name, color]);

  useEffect(() => { editor?.setEditable(canWrite); }, [editor, canWrite]);
  return <EditorContent editor={editor} />;
}
```

- Use a distinct `field` name per editor. Don't use `"storage"` (reserved for Live storage).
- Include `provider` in the `useEditor` deps: it changes after a reset.

### 6.7 Viewers and access denied

From [`demo/src/App.tsx`](../demo/src/App.tsx).

```tsx
const status = useStatus();
const room = useRoom();
if (status === "forbidden") return <AccessDenied reason={room.getAuthError()} roomId={room.id} />;

const canWrite = useSelf()?.canWrite ?? false;      // false for room:read, and until authenticated
<button disabled={!canWrite}>Add</button>
```

The server ignores viewers' document updates regardless of the UI 🟢; disabling controls is for user experience, not security.

### 6.8 Handling rejections

Register once, near the top of the room subtree, and report to a toast system that lives **outside** `<RoomProvider>`:

```tsx
useRejectionListener(({ reason }) =>
  toast(`Rejected by the server: ${reason}. Your copy was reset to the server's state.`, "error"),
);
```

On a rejection the client throws away its local document, reconnects, remounts the subtree, and keeps presence and identity 🟢. Any other edits not yet sent are lost.

---

## 7. Rules and gotchas

| # | Rule | Why |
|---|---|---|
| 1 | Keep app state outside `<RoomProvider>` | The subtree remounts after a rule-violation reset |
| 2 | Handle `null` from every storage hook | Data arrives after the first sync, not on mount |
| 3 | Don't write before storage loads | `ctx.storage` throws; writing early could overwrite server data |
| 4 | Gate writes on `useSelf()?.canWrite` | Viewers get `ReadOnlyError` |
| 5 | Model concurrently edited data as Live structures | Plain JSON values are replaced whole (last writer wins) |
| 6 | Use Tiptap for multi-user text | Plain string fields don't merge keystrokes |
| 7 | Treat `roles` as a UI hint | Decoded from the token without verification; the server decides |
| 8 | Change server-owned fields only via `useCommand` | Direct writes are rejected and reset the room |
| 9 | Throttle presence and drag writes | Presence is capped at 8 KiB per user; each storage write adds to document history. 🟡 The whiteboard writes once per pointer move while dragging, which works but is chatty |
| 10 | Don't cache `room.doc` / `room.provider` | Both are replaced on reset |
| 11 | Put `useOthers()` consumers in small components | Every remote cursor move re-renders them |
| 12 | Pass correct `deps` to `useMutation` | Same semantics as `useCallback`; stale closures otherwise |
| 13 | Use `LiveList.move` carefully | 🟢 It's a delete plus a copy: old references to the moved item point at the deleted copy. 🟡 A concurrent edit to that item can be lost |
| 14 | Insert each Live structure once | Use `.clone()` for a second copy |

Also safe to know:

- **React StrictMode is fine** 🟢. Leaving a room is deferred one tick, so StrictMode's mount → unmount → mount doesn't reconnect.
- **Same room twice** (two providers with the same `id`) shares one connection.
- **Reconnects** are automatic and re-fetch a token. Stale presence is cleared while offline 🟢 (checked manually).

---

## 8. Local development and testing

```powershell
npm install
npm run dev        # server on :1234, demo on http://localhost:5173
npm test           # end-to-end tests (real server, temp SQLite)
npm run typecheck
```

Demo users (pick with `?user=`):

| User | Access | Roles |
|---|---|---|
| `alice` | write `demo-*` | `approver` |
| `bob` | write `demo-*` | — |
| `carol` | read `demo-*` (viewer) | — |
| `mallory` | no access to `demo-*` (shows `forbidden`) | — |

Pages: `http://localhost:5173/?user=alice&room=demo-1` (presence, storage, approvals, Tiptap) and `http://localhost:5173/canvas.html?user=alice` (whiteboard). Open two windows as different users to see sync.

Frontend environment variables ([`demo/.env.example`](../demo/.env.example)): `VITE_COLLAB_HTTP_URL` (token endpoint host) and `VITE_COLLAB_WS_URL` (use `wss://` behind HTTPS). The collab server only accepts `/api/auth` calls from origins in `ALLOWED_ORIGINS`; add your app's dev origin there.

**Tests without React.** `client.enterRoom(id, { initialPresence, initialStorage })` returns `{ room, leave }` with the same capabilities as the hooks (`room.mutate`, `room.runCommand`, `room.getStorage()`, `room.subscribeStorage`, …). [`server/test/e2e.test.ts`](../server/test/e2e.test.ts) uses this against a real server; copy that setup for integration tests.

**Storage export/import (HTTP).** `GET /api/rooms/:room/storage` returns a room's storage as Liveblocks typed JSON; `POST` to the same path replaces it. Both need `Authorization: Bearer <token>` from the token endpoint (read access to export, write to import) 🟢 ([`server/src/http.ts`](../server/src/http.ts)). Useful for fixtures and seeding.

---

## 9. Known limits that affect the frontend

Full detail in the [README](../README.md#what-this-does-not-cover); this is the subset that changes how you build UI.

- 🔴 **No undo/redo for Live storage.** Tiptap has its own (Yjs) undo; storage edits don't.
- 🔴 **No offline persistence.** Edits made offline survive only while the tab is open.
- 🔴 **Live storage isn't validated by the server.** Any writer can write anything under `storage`; only the demo to-do array has rules. Don't treat storage contents as trusted.
- 🔴 **No comments, threads, notifications or mentions.**
- 🔴 **No rate limiting.** Only size caps (events 16 KiB, presence 8 KiB, frames 4 MiB).
- 🟡 **First-load race.** Two writers opening an empty room at the same moment may both write `initialStorage`; one wins and anything already written into the other is lost. Not tested.
- 🟡 **Offline clients and rules.** A client returning with a large batch that includes one rule-breaking edit loses the whole batch, editor text included. Not tested.
- 🟡 **Access changes are not instant.** Permissions and roles change at the next reconnect (token lifetime 1 hour in the demo).

---

## 10. Integration checklist

- [ ] SDK consumable from the app's build (workspace or published package), `yjs` deduped
- [ ] Token endpoint on the CollabiQ backend implementing [4.3](#43-the-auth-contract-your-backend-must-meet), sharing `AUTH_SECRET` and issuer with the collab server
- [ ] App origin added to the collab server's `ALLOWED_ORIGINS` (if calling its HTTP API directly)
- [ ] One `collab.ts` per data model exporting typed hooks
- [ ] `<RoomProvider>` placed below app-level state (toasts, routing, stores)
- [ ] Loading states for `null` storage and for `connecting` / `reconnecting`
- [ ] Access-denied UI for `forbidden`
- [ ] Write controls disabled when `canWrite` is false
- [ ] Rejection listener wired to a toast outside the room
- [ ] Presence throttled; cursor layer isolated in its own component
- [ ] Governed fields changed only through commands (and the server has rules for them)

---

## 11. Open questions / decisions needed

1. **How does the frontend consume the SDK?** Monorepo workspace, or a built and published package? Who owns versioning and breaking changes (the generic order already changed once in this repo)?
2. **Real authentication.** Which CollabiQ session backs the token endpoint, which service hosts it, and where do `roles` (such as `approver`) come from?
3. **Room granularity and schema.** Is a room one Workstream, one Node, or something else? What does the Workstream → Node data look like in storage? This doc deliberately doesn't propose a schema; it needs the product owner and someone who knows the Workstream/Node model.
4. **Which fields are governed?** Approval and gate state, ownership, and anything else that must not be forgeable need server rules and commands written in [`server/src/rules/`](../server/src/rules/) before the frontend can depend on them.
5. **Is reject-and-reset acceptable UX?** After a rule violation the user loses unsynced edits and the room subtree remounts. Fine for forged writes; harsh for a stale offline client. Product needs to accept this or fund an alternative.
6. **Undo/redo and offline expectations.** If users expect either for Live storage, it's new SDK work, not frontend work.
