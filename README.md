# Collab POC: a Liveblocks-style realtime layer on Hocuspocus + Yjs

A proof of concept showing that the **realtime core** of Liveblocks (rooms, presence,
shared storage, broadcast events, permissions, persistence, collaborative text) can be
built on open-source parts: [Hocuspocus](https://tiptap.dev/docs/hocuspocus) (WebSocket
server) and [Yjs](https://yjs.dev) (CRDT), plus a **server-side rules layer** so that
approvals and other governed data can't be forged by a client.

It is **not** a full Liveblocks replacement. See [What this does not cover](#what-this-does-not-cover).

> The Liveblocks comparisons below come from general knowledge of Liveblocks' public API,
> not from its current docs. Check names and semantics against their docs before relying on them.
> Hocuspocus here is v4.11.0; the code was written against the installed source, not older docs.

## Run it

Needs Node 22+ (tested on 24).

```powershell
npm install
npm run dev        # server on :1234, demo on http://localhost:5173
npm test           # 61 end-to-end tests (real server, temp SQLite file)
npm run typecheck
```

The SDK supports React `^18.2.0 || ^19`. The repo installs React 19; to check React 18 as well:

```powershell
npm run setup:react18      # installs React 18 into compat/react18 (outside the workspaces)
npm run typecheck:react18  # SDK + demo against the React 18 types
npm run dev:react18        # same as dev, but the demo runs on React 18
npm run build:react18 -w demo
```

Open two browser windows:

- `http://localhost:5173/?user=alice&room=demo-1`
- `http://localhost:5173/?user=bob&room=demo-1`

A **Miro-style whiteboard** at `http://localhost:5173/canvas.html?user=alice` (room `demo-board`) uses the SDK.
It's an infinite canvas: drag the empty board or hold Space to pan, scroll to pan, and Ctrl+scroll or the
zoom buttons to zoom; "fit" frames everything.
- **Tools** (left toolbar; shortcut letters): select (V), hand (H), sticky note (N), rectangle (R),
  ellipse (O), text (T), pen (P) and eraser for pen strokes (E).
- **Editing:** click to select, drag to move, use the corner handle to resize, double-click to edit text,
  and press Delete to remove. A bar above the selection changes the colour or brings the item to the front.
  The board title is editable.
- **Storage:** each item is a `LiveObject` in a `LiveMap`. One person can move an item while another
  edits its text, and both changes are kept. Moves sync live while dragging.
- **Presence:** cursors with name tags, each user's selection outlined in their colour, and pen strokes
  as they are drawn. Positions are in world units, so they line up whatever each person's zoom.
- **Viewers** can pan and zoom only.

Limits:
- 🔴 **The server doesn't check whiteboard storage.** Any writer can delete or change anyone's items, and
  the `by` field is set by the client. The to-do guard pattern could restrict this, but I haven't done it.
- 🟡 **Same-field edits: last writer wins.** Two people typing in the same sticky at once keep one text;
  text isn't merged character by character.
- 🟡 **Dragging sends one storage update per pointer move.** That's fine for a demo, but it is chatty on
  the network and adds to document history.
- 🔴 **Not built:** multi-select and marquee selection, connectors and arrows, undo/redo, frames,
  images, comments, a minimap, and mobile pinch-zoom (trackpad pinch works through Ctrl+wheel).

The menu at the top switches between pages. Another page, `http://localhost:5173/example.html?user=alice`, runs the standard
`@hocuspocus/provider-react` example (`<HocuspocusRoom>` + Tiptap) against the same server, without
this SDK. Its changes from the upstream example are marked `CHANGED` in `demo/src/example/App.tsx`:
- a token, because the server refuses connections without one;
- a `demo-example-document` room name, because the demo users may only open `demo-*` rooms;
- a read-only editor for viewers.

Demo users: `alice` (writer **and approver**), `bob` (writer), `carol` (read-only viewer),
`mallory` (no access to `demo-*` rooms). The header links switch users. You should see live
cursors, avatars, a shared to-do list with an approval workflow, reactions, and a shared
rich-text editor with remote carets.

To see the rules at work: as `bob`, add an item and press **Submit**; as `alice`, press **Approve**.
Then as `bob`, press **Try to cheat**. It edits the Yjs document directly to approve an item. The
server rejects it, nobody else sees it, and Bob's copy resets to the server's state.

## Users

Users who can sign in are rows in the `users` table of the same SQLite file as the rooms
(`server/src/users-db.ts`): id, name, color, avatar, room permissions (`perms`, JSON) and `roles`
(JSON). When the table is empty the server fills it with the demo users, unless
`NODE_ENV=production` or `SEED_DEMO_USERS=0`. There are no passwords, and no API for managing
users yet: add or change them with SQL.

A WebSocket connection (and the room storage endpoint) needs a valid token **and** a `sub` that is
in this table, so your own token endpoint must add its users here. An unknown user is refused with
`forbidden`. The check runs when a connection authenticates, so removing a user does not close
connections already open. `ALLOW_ANY_USER=1` (never in production) turns the check off.

## API docs (Swagger)

With the server running, open <http://localhost:1234/docs> for Swagger UI over every HTTP route.
The OpenAPI description is at `/openapi.json` and is written by hand in `server/src/openapi.ts`:
change it together with the routes. On by default, off when `NODE_ENV=production`
(`API_DOCS=0` / `1` overrides).

## How it maps to Liveblocks

| Liveblocks | Here | Where |
|---|---|---|
| Room | A Hocuspocus document; room id = document name | |
| `authEndpoint` + access tokens (`prepareSession`) | `POST /api/auth` returns a room-scoped HS256 JWT (permissions and roles). Hocuspocus `onAuthenticate` verifies it and maps `room:read` to a read-only connection | `server/src/http.ts`, `auth.ts`, `realtime.ts` |
| ID tokens (`identifyUser`) | `POST /api/identify` returns a JWT with identity and roles but no permissions. The room registry decides access | `server/src/http.ts`, `rooms-db.ts`, `realtime.ts` |
| `getRooms`, `getOrCreateRoom`, `updateRoom`, `deleteRoom` (Node SDK / REST) | Room admin API under `/api/rooms`, behind a server-only `ADMIN_SECRET`. See [Room registry and admin API](#room-registry-and-admin-api) | `server/src/admin-api.ts`, `rooms-db.ts` |
| Presence (`useMyPresence`, `useOthers`, `useSelf`) | Yjs awareness. The server overwrites `user` with the verified identity | `sdk/src/room.ts`, `server/src/realtime.ts` |
| Storage (`LiveObject` / `LiveList` / `LiveMap`, `initialStorage`, `useStorage(selector)`, `useMutation(({ storage }) => …)`) | Same names and shapes, built on `Y.Map` / `Y.Array` under one top-level `Y.Map` named `storage`. See [Live storage](#live-storage) | `sdk/src/live.ts`, `room.ts`, `react.ts` |
| (lower level) | Top-level `Y.Array` / `Y.Map` by name: `useStorageArray`, `useStorageMap`. The to-do list uses these | `sdk/src/react.ts` |
| Broadcast events (`useBroadcastEvent`, `useEventListener`) | Hocuspocus stateless messages. The server re-broadcasts with the verified sender and skips the sender | `server/src/realtime.ts` |
| Liveblocks Yjs / text editor | The same `Y.Doc`. Tiptap runs on `room.doc` + `room.provider` | `demo/src/components/NotesEditor.tsx` |
| Persistence | `@hocuspocus/extension-sqlite` (one Yjs binary blob per room) | `server/src/server.ts` |
| `createClient`, `enterRoom`, `createRoomContext` | Same shape | `sdk/src/client.ts`, `react.ts` |
| (no direct equivalent that I know of) server-enforced rules and commands | `rules/` on the server, `useCommand` / `useRejectionListener` in the SDK | `server/src/rules/`, `sdk/src/room.ts` |

## Using the SDK

Frontend engineers integrating this into a React app: start with the
[React integration spec](docs/frontend-react-integration.md) (setup, auth contract, hook reference, recipes, open questions).
What core-workspace would need from this repo to replace Liveblocks: [gap analysis](docs/liveblocks-parity-gaps.md).

```ts
// collab.ts
type Storage = {
  project: LiveObject<{ name: string; tags: LiveList<string>; starredBy: LiveMap<string, boolean> }>;
};

export const { RoomProvider, useStorage, useMutation, useOthers, useCommand, ... } =
  createRoomContext<Presence, Storage, Events>(   // same generic order as Liveblocks
    createClient({
      url: "ws://localhost:1234",
      // Call YOUR backend, return { token }. Runs on every (re)connect.
      authEndpoint: (room) => fetch("/api/auth", { method: "POST", body: JSON.stringify({ room }) }).then((r) => r.json()),
    }),
  );
```

```tsx
<RoomProvider
  id="demo-1"
  initialPresence={{ cursor: null }}
  initialStorage={() => ({ project: new LiveObject({ name: "Untitled", tags: new LiveList([]), starredBy: new LiveMap() }) })}
>
  <App />
</RoomProvider>

const name    = useStorage((root) => root.project.name);           // null until loaded; re-renders only when it changes
const stars   = useStorage((root) => [...root.project.starredBy.keys()], shallow);
const rename  = useMutation(({ storage }, v: string) => storage.get("project").set("name", v), []);
const others  = useOthers();                          // [{ connectionId, id, info, presence, canWrite }]
const self    = useSelf();                            // { id, info, canWrite, roles }  (roles are a UI hint only)
const todos   = useStorageArray<Todo>("todos");       // null until synced
const addTodo = useMutation(({ getArray }, text: string) => { /* one Yjs transaction */ }, []);
const send    = useBroadcastEvent();                  // send({ type: "reaction", emoji: "🎉" })
const command = useCommand();                         // await command("approve", { id })  (rejects with CommandError)
useRejectionListener(({ reason }) => toast(reason));  // the server rejected a direct write
```

`useRoom()` exposes the raw `room.doc` (Yjs) and `room.provider` (Hocuspocus) for editors and other Yjs bindings.

### `@hocuspocus/provider-react` hooks

`<RoomProvider>` also fills `@hocuspocus/provider-react`'s room context with the room's provider. The
official hooks therefore work anywhere inside it, and so does code written for that package, such as
Tiptap setups using `useHocuspocusProvider()`. They are re-exported from `@collab-poc/sdk/react`:

```tsx
import { useHocuspocusProvider, useHocuspocusSyncStatus } from "@collab-poc/sdk/react";

const provider = useHocuspocusProvider();                 // the room's HocuspocusProvider
const saving   = useHocuspocusSyncStatus() === "syncing"; // local edits not yet acknowledged
```

Also available: `useHocuspocusConnectionStatus`, `useHocuspocusEvent` and `useHocuspocusAwareness`.

- **Why not `<HocuspocusRoom>` itself?** It creates and owns its own provider. This SDK must own the
  provider: the token callback, the reset after a rule violation, server commands and the non-React
  `Room` (used by the tests) all depend on it. After a reset, the context points at the new provider,
  and the subtree remounts.
- **The shared-socket context (`HocuspocusContext`) is deliberately not filled.** A `<HocuspocusRoom>`
  nested inside would piggyback on a socket that a reset destroys. Each room uses its own socket.
- **Prefer `useOthers` over `useHocuspocusAwareness`.** `useOthers` lists only users whose identity the
  server stamped. `useHocuspocusAwareness` returns raw awareness states, including unverified ones.

## Live storage

`LiveObject`, `LiveList` and `LiveMap` (`sdk/src/live.ts`) follow the Liveblocks API as I know it
from general knowledge. I didn't check against their current docs, so method-level differences are possible.

| Structure | Yjs type | Concurrent behaviour |
|---|---|---|
| `LiveObject` | `Y.Map` | Per key, last writer wins. Two people editing different keys both keep their change. |
| `LiveList` | `Y.Array` | Concurrent inserts are all kept, in the same order for everyone. |
| `LiveMap` | `Y.Map` plus a hidden marker key | Per key, last writer wins. The marker tells a `LiveMap` apart from a `LiveObject` when it arrives from another client. |

- The **root** is a `LiveObject` stored in a top-level `Y.Map` named `storage`. Nest Live structures as deep as you like.
- **Plain JSON values are immutable.** Change them by replacing them, as in Liveblocks. A string field
  is replaced as a whole, so two people typing in the same field don't merge character by character.
  Use the rich-text editor (`Y.XmlFragment`) for that.
- **`useStorage(selector, isEqual?)`** reads an immutable, frozen snapshot. Unchanged subtrees keep
  their identity between changes, so selectors and `React.memo` don't re-render needlessly. `shallow` is
  exported for selectors that build new arrays or objects. Before the first sync it returns `null`.
- **`initialStorage`** fills only keys that are missing after the first sync, written by a user who can
  write. It never overwrites existing data.
- **Values are checked before anything is written.** The SDK refuses `undefined`, `NaN`, class instances,
  Live structures inside plain JSON, and inserting the same Live structure twice (use `.clone()`). A bad value
  deep inside a new tree means none of that tree is written.
- **Viewers can't write**, even through a Live structure used outside `useMutation`: it throws `ReadOnlyError`.
- **Writes before storage has loaded are refused** (`ctx.storage` throws). Writing early could replace
  a whole subtree that already exists on the server.

### Differences and limits (Live storage)

- 🟢 **`LiveList.move` is a delete plus a copy.** Yjs has no native move. The moved item is a new
  structure afterwards: old references to it point at the deleted copy. Tested.
- 🟡 **A move can drop a concurrent edit.** If someone edits an item at the moment another user moves
  it, that edit lands on the deleted copy and is lost. This follows from the design; not tested.
- 🟡 **First-load race.** If two writers open an *empty* room at the same moment, both may write the
  same initial key. Yjs keeps one of the two, and anything already written into the other is lost.
  Liveblocks avoids this server-side, as far as I know (general knowledge). A fix here would be to create
  initial storage on the server. Not tested.
- 🔴 **The server doesn't validate Live storage.** Unlike the to-do list, any writer can put anything
  under `storage`. The same guard as the to-do rules can govern it, but I haven't written rules for it.
- 🔴 **Not built:** undo/redo history, `room.batch` (use `useMutation`), deep-equality selectors,
  and storage-change webhooks.
- **Breaking change in this repo:** `createRoomContext` and `Room` now take `<Presence, Storage, Events>`
  (previously `<Presence, Events>`).

## Server-side rules

In a CRDT, every client holds the whole document, so anyone with `room:write` could otherwise write
anything, including "approved by Alice". The server therefore enforces two things for governed data.
The demo governs the `todos` array in rooms matching `demo-*` (`server/src/rules/index.ts`).

1. **A guard on direct writes.** Before the server applies a client's document update, it checks
   the result against the rules. If a rule breaks, the update is **never applied or broadcast**, and
   that client's connection is closed with a reason. The rules in `server/src/rules/todos.ts`:
   - Shape: only the known fields; text 1 to 200 characters; `done` is a boolean; at most 100 items; unique ids.
   - New items start as `draft`, with no approver.
   - `status`, `approvedBy` and `approvedAt` can't be changed by a direct write.
   - Items that are `pending` or `approved` are locked: no edits, and only users with the `approver`
     role may delete them.
2. **Commands for controlled transitions.** `submit`, `approve` and `reopen` are sent as requests
   (`useCommand`), not document writes. The server checks the caller's role and the item's state,
   makes the change itself, and stamps `approvedBy` from the **verified token**, never from the request.
   Roles come from the signed token, so a client can't grant itself one.

When the guard rejects an update, the client can't "undo" it (Yjs has no way to un-apply a local
change), so the SDK throws away its local document, reconnects with a fresh one, and tells the app via
`useRejectionListener`. Presence and identity are kept. **Everything under `<RoomProvider>`
remounts on a reset**, so keep app-level state (like the toast list in the demo) outside it.

### Trade-offs and limits of the rules layer

- 🟢 **All-or-nothing.** An update is rejected as a whole. A transaction that mixes a valid change and
  an invalid one loses both (tested). Because the offender then resets to a fresh document, any other
  edit that was still unsynced is lost too.
- 🟡 **Collateral loss for offline clients.** I expect a client that was offline for a long time to
  reconnect with one big update, so one illegal edit would also discard its legal edits, including
  editor text. This follows from the design but I haven't tested that mix.
- 🟢 **Only the reason text reaches the client.** Hocuspocus closes the socket with a numeric code, but
  the provider hands the client only the reason string. The SDK recognises a rejection by the
  `rule-violation: ` prefix (`RULE_VIOLATION_PREFIX` in `sdk/src/protocol.ts`).
- 🟢 **Cost grows with governed data.** The server keeps a shadow copy of the governed types and
  compares before and after for every update that touches them. That's fine for 100 items, and
  untested beyond that. Updates that don't touch governed types (such as the editor) skip the check.
- 🟡 **Concurrent updates.** Each update is validated against the state at that moment, and the
  validation and the apply aren't one atomic step. Two updates that are each legal alone but illegal
  together (for example a combined item count over the limit) could in theory both pass. I haven't
  built a test that provokes this.
- 🟡 **Roles are fixed per connection.** Changing a user's roles takes effect on their next token fetch
  and reconnect, like permissions.
- 🟡 **Single process only.** The shadow copies and the command handling live in one Node process.
  I haven't tried them with Hocuspocus' Redis extension and wouldn't assume they work there.
- 🔴 **Rules aren't retroactive.** Data saved before a rule existed isn't migrated. In this repo, the
  `demo-1` to-do from the first version has no `status`, so it counts as locked: only an approver can
  delete it, and the demo shows no status badge for it. A real rollout needs a migration step.
- 🔴 **Rules are code, per room pattern.** Adding a governed type means writing a guard in
  `server/src/rules/` and registering it. There is no schema language and no admin UI.
- 🔴 **Rejections are logged to the console only.** No audit trail, metrics or alerting.

## Room registry and admin API

Ported from core-workspace's `server/collab` (its local room manager), and hardened for use beyond
localhost. Tests: `server/test/rooms.test.ts`.

**Registry.** A `rooms` table sits next to the SQLite extension's `documents` table, on the same
handle. Each room has `id`, `createdAt`, `lastConnectionAt`, `metadata` (string or string-array
values), `defaultAccesses` and `usersAccesses`. A room is registered by the admin API or on its first
**admitted** connection; a refused connection leaves no row.

**Who decides access** depends on the token, as in Liveblocks:

- **Access token** (`/api/auth`, has `perms`): the token decides. The registry is not consulted.
- **Identity token** (`/api/identify`, no `perms`): the registry decides. The user gets the more
  permissive of the room's `defaultAccesses` and their own `usersAccesses` entry. `room:write` or
  `*:write` → read-write; `room:read` or `*:read` → read-only; anything else grants nothing.
  A room not registered yet is judged by `NEW_ROOM_ACCESSES` (default `room:write`, so open).

**Room limit.** `MAX_CONNECTIONS_PER_ROOM` (default 0, no limit) refuses further connections with the
reason `room-full`. The count is taken at authentication, so two connections arriving together can
both get in. The SDK shows `room-full` as status `forbidden`, with `getAuthError() === "room-full"`; it
does not yet retry on its own (parity doc A8).

**Admin API.** Every call needs `Authorization: Bearer <ADMIN_SECRET>`. Without `ADMIN_SECRET`
set, the API answers 503. Never send this secret to a browser.

| Call | Does |
|---|---|
| `GET /api/rooms?startingAfter=&limit=` | Pages in id order: `{ data, nextCursor }` (limit 1–1000, default 100) |
| `GET /api/rooms/:id` | The room, or 404 |
| `PUT /api/rooms/:id` `{ metadata?, defaultAccesses? }` | Creates it if missing; an existing room comes back unchanged |
| `PATCH /api/rooms/:id` `{ metadata?, defaultAccesses?, usersAccesses? }` | Merges; a `null` value removes that key or user. Drops everyone in the room so they reconnect under the new rules |
| `DELETE /api/rooms/:id` | Drops everyone, waits for the document to unload, removes the room and its stored document. 204 |
| `GET /api/users` | Every user: `{ data }` |
| `POST /api/users/demo` `{ count? }` | Creates `user-01`, `user-02`, ... (default 20, at most 99), who write in `demo-*` rooms without a password. Existing ones are left alone. Refused in production |

**Metrics.** `GET /metrics?seconds=10` (1–60) needs the admin secret only when `NODE_ENV=production`;
otherwise anyone who can reach the server can read it, room ids included. It reports, for the last complete
seconds: storage updates per second and their size, presence messages per second, database saves
(count, duration, size), per room and for the whole server, plus CPU, memory and event loop delay.
`total` counts since the start. It is JSON, not the Prometheus format, and has no CORS headers. It
does not measure what the server sends out, or the delay people see. Code: `server/src/metrics.ts`.

**Dashboard.** <http://localhost:1234/> draws `/metrics?seconds=30` live, every two seconds. In
production it asks for the admin secret and keeps it in that browser tab (`sessionStorage`) until the
tab closes or you press *Forget secret*; serve it over HTTPS there, as the secret is sent with every
request. Code: `server/src/dashboard.ts` and `server/src/dashboard/`.

```powershell
Invoke-RestMethod "http://localhost:1234/metrics?seconds=30" | ConvertTo-Json -Depth 6
```

The admin secret also works on `GET`/`POST /api/rooms/:id/storage`, for migrations.

Differences from core-workspace's version:

- 🟢 Signed tokens instead of its unsigned JSON identity, and an admin secret instead of an open API.
- 🟢 One SQLite handle for both tables. Its two handles split `:memory:` into two databases, so a
  delete there could not reach the document.
- 🟢 **Its PATCH and DELETE did not make clients reconnect.** `instance.closeConnections()` sends a
  document-level close. The provider then marks itself unauthenticated but keeps the socket open and
  never authenticates again (checked in `@hocuspocus/provider` 4.11). Here the server closes the
  socket, so the provider reconnects and authenticates again. Other rooms on the same socket reconnect too.
- 🟢 New connections are refused while a room is being deleted. Without that, the provider's immediate
  reconnect reloads the document and the delete times out.
- Not ported: its `storage-json.ts` (core-workspace's board template shape). This repo's storage
  export (Liveblocks typed JSON) stays.

Limits:

- 🔴 **A deleted room can come back.** A client that still holds the room can enter it again and its
  local copy syncs back. With identity tokens, set `NEW_ROOM_ACCESSES=` (empty) so unregistered rooms are
  closed; the delete then sticks (tested). An access token for a matching pattern can always recreate it.
- 🟡 `metadata` and permission strings are stored as given. Unknown permission strings (for example
  `comments:write`) are kept but grant nothing, because comments are not built.
- 🟡 Groups (`groupsAccesses`) are not supported.

## What the server enforces (and the tests prove)

Each of these has a test. For the older items I confirmed each test fails when the protection is removed.
For the rules, I broke seven things on purpose and each break was caught by at least one test:
the guard never rejecting, no role check on commands, direct changes to `status`, no locking of
pending or approved items, anyone deleting reviewed items, the approver taken from the request, and a
stale shadow copy. The individual schema checks (length, unknown field, wrong type) were covered only by the
"guard never rejects" break, not removed one at a time.

- Tokens: bad signature, expired, or issued for another room means the connection is refused.
- Viewers (`room:read`): the server ignores their document updates (not just the UI), and the SDK
  throws `ReadOnlyError` before writing so the local copy can't silently diverge. Viewers can't run commands either.
- Identity: clients can't claim to be someone else in presence or in broadcast events. Unknown
  awareness fields are dropped, and a user can't send presence updates for another user's client id.
- Limits: events over 16 KiB are dropped; presence over 8 KiB is stripped down to the verified identity; WebSocket frames over 4 MiB close the socket.
- Reconnect: the client re-fetches a token and re-syncs; stale presence is cleared while offline.
  (Checked manually by killing and restarting the server with the demo open.)
- Live storage: nested trees sync; concurrent edits to different keys and concurrent list pushes both
  survive; `initialStorage` never overwrites; `LiveMap` stays a `LiveMap`; moves keep nested contents
  live; viewers can't write; bad values are refused before any change; storage works after a reset.
  I broke seven things on purpose and each break was caught: no snapshot invalidation for remote changes,
  no invalidation of ancestors, no viewer guard, `initialStorage` overwriting, no `LiveMap` marker,
  no value validation, and `move` copying plain data instead of Live structures. The test missed that
  last break at first, so I strengthened it.
- Rules: forged approvals, schema violations, edits to locked items and unauthorised deletes are
  rejected, never reach other clients, and the offender recovers without a reconnect loop.
  Commands refuse the wrong role, the wrong state, viewers and unknown names.

## What this does not cover

Be clear-eyed about these before calling it an "alternative":

- **Comments / threads, notifications, inbox, mentions.** Not built. These are separate Liveblocks
  products and a large part of the surface.
- **Webhooks and most of the REST API** (for example "room storage changed", server-side mutation, user-joined events).
  Room management and storage import/export exist (see [Room registry and admin API](#room-registry-and-admin-api)).
  Hocuspocus has the hooks for the rest (`onChange`, `onStoreDocument`, `DirectConnection`), but none of it is wired up here.
- **Rules beyond the to-do demo.** The rules layer is a working pattern for one governed array, not a
  general policy engine. See the limits above.
- **Rate limiting and quotas.** Only size caps. Nothing stops a client flooding presence, events or commands.
- **Token revocation.** Tokens last 1 hour. With access tokens, removing someone's access or role takes effect
  at their next (re)connect. With identity tokens, a registry change via `PATCH /api/rooms/:id` applies at once.
- **Horizontal scale.** One Node process and one SQLite file. Hocuspocus has a Redis extension for
  multi-instance, which I didn't try. Use a real database (Postgres) for production.
- **Offline persistence in the browser** (IndexedDB). Edits made while offline survive only as long as the tab does.
- **Render optimisation.** `useStorageArray` re-renders on any change to that array; there are no
  fine-grained selectors like Liveblocks' `useStorage(selector)`.
- **Document growth.** Yjs keeps edit history (tombstones) in the document. Long-lived, heavily edited
  rooms get bigger; there is no compaction or retention policy here.
- **Observability and admin UI** (dashboard, room inspector, usage metrics, devtools).
- **Demo auth is fake.** `/api/auth` trusts a `user` field in the request body. It exists only so you
  can try different users. Replace `handleAuth` with a real session check.
  The server also falls back to a built-in dev signing secret unless `AUTH_SECRET` is set
  (it refuses to start with it when `NODE_ENV=production`).

## Open questions / decisions needed

1. **Room granularity.** What is one room in the real product: a workspace, a project, a single
   document? This drives permissions, how big documents get, and how persistence behaves.
2. **Is reject-and-reset acceptable?** A client that breaks a rule loses its unsynced edits and its
   page subtree remounts. That's fine for a forged write, which a normal UI never produces. It is harsher
   for a stale offline client whose edits conflict with a rule. Alternatives: per-change rejection with
   partial apply (more complex, weaker guarantees), or keeping governed state outside the CRDT behind a normal API.
3. **Which data is governed?** The rules cover the to-do list only. Someone who knows the real
   Workstream and Node model needs to say which fields are controlled (approval state, ownership,
   gate status) and who may change them. I haven't seen that model, so none of it is based on it.
4. **Which Liveblocks features are actually used today?** If it's mainly presence + storage + a
   text editor, this approach fits. If Comments/Notifications matter, the build cost grows a lot.
5. **Hosting and ops.** Who runs it, what scale (concurrent rooms and users per room), and what the
   availability target is. This decides Redis vs single node and SQLite vs Postgres.
6. **Identity and roles source.** Which system issues the real session that `/api/auth` should trust,
   and where do roles like `approver` come from?

## Layout

```
server/   Hocuspocus server: auth, HTTP endpoints, room registry + admin API, presence/event hooks, rules (guard + commands), SQLite, e2e tests
sdk/      Client SDK (framework-free Room + React bindings), shared wire protocol
demo/     Vite + React demo (LiveObject project card, cursors, approval workflow, reactions, Tiptap editor)
```

Configuration (environment variables): `PORT` (1234), `DB_PATH`, `AUTH_SECRET`, `ALLOWED_ORIGINS`
(browser origins allowed to call `/api/auth`; default is the Vite dev origin), `ADMIN_SECRET`
(turns on the room admin API, and `/metrics` in production), `MAX_CONNECTIONS_PER_ROOM` (0 = no limit), `NEW_ROOM_ACCESSES`
(`room:write`; empty = unregistered rooms are closed to identity tokens), `LOG_EVENTS`
(lifecycle log via the Hocuspocus Logger extension; on except in production, `0` turns it off) and
`LOG_CHANGES` (`1` also logs every document update; noisy).
Demo build-time: `VITE_COLLAB_HTTP_URL`, `VITE_COLLAB_WS_URL`.

To change them, copy the examples and edit (both copies are git-ignored):

```powershell
Copy-Item server/.env.example server/.env
```

```powershell
Copy-Item demo/.env.example demo/.env
```

The server's `dev` and `start` scripts load `server/.env` if it exists (Node `--env-file-if-exists`,
which prints a one-line notice when the file is missing). Vite loads `demo/.env` itself. Real environment
variables override both files. Tests ignore `server/.env`.
