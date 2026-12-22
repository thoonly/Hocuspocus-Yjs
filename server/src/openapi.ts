/**
 * The OpenAPI description of the HTTP API, shown by Swagger UI at /docs (see docs.ts).
 * Written by hand: change it together with http.ts and admin-api.ts.
 */

const json = (schema: object, example?: unknown) => ({
  "application/json": { schema, ...(example === undefined ? {} : { example }) },
});
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const error = (description: string) => ({ description, content: json(ref("Error")) });
const ok = (description: string, schema: object, example?: unknown) => ({
  description,
  content: json(schema, example),
});

const tokenResponse = ok("A signed token, valid for one hour.", ref("Token"));
const internalError = error("Internal error.");
const tooLarge = (limit: string) => error(`Body larger than ${limit}.`);

const adminOnly = [{ adminSecret: [] }];
const adminErrors = {
  "401": error("Admin secret missing or wrong."),
  "500": internalError,
  "503": error("The admin API is off: `ADMIN_SECRET` is not set."),
};

const roomIdParam = (maxLength: number, pattern?: string) => ({
  name: "roomId",
  in: "path",
  required: true,
  schema: { type: "string", minLength: 1, maxLength, ...(pattern ? { pattern } : {}) },
  example: "demo-1",
});
const storageRoomId = roomIdParam(128, "^[\\w:.-]{1,128}$");
const adminRoomId = roomIdParam(255);

const storageExample = {
  liveblocksType: "LiveObject",
  data: {
    title: "Roadmap",
    items: { liveblocksType: "LiveList", data: ["first", "second"] },
  },
};

const activityProperties = {
  storage: {
    type: "object",
    description: "Changes to room documents.",
    properties: {
      updatesPerSecond: { type: "number" },
      bytesPerSecond: { type: "number" },
      averageBytes: { type: "number" },
      maxBytes: { type: "integer" },
    },
  },
  presence: {
    type: "object",
    description: "Presence messages received from clients.",
    properties: { messagesPerSecond: { type: "number" } },
  },
  saves: {
    type: "object",
    description: "Database saves: encoding the whole document and writing it.",
    properties: {
      count: { type: "integer" },
      failed: { type: "integer" },
      averageMs: { type: "number" },
      maxMs: { type: "number" },
      averageBytes: { type: "number" },
    },
  },
  total: {
    type: "object",
    description:
      "Counted since the server started. A room's own count restarts if it is closed and quiet for a minute.",
    properties: {
      updates: { type: "integer" },
      updateBytes: { type: "integer" },
      presenceMessages: { type: "integer" },
      saves: { type: "integer" },
      failedSaves: { type: "integer" },
    },
  },
};

export const openApiDocument = {
  openapi: "3.1.0",
  info: {
    title: "Collab server HTTP API",
    version: "1.0.0",
    description: [
      "HTTP routes of the Hocuspocus + Yjs collab server.",
      "",
      "Realtime sync runs over WebSocket on the same port and is not described here.",
      "Every `/api/*` route also answers an `OPTIONS` preflight with 204 and, for an origin in",
      "`ALLOWED_ORIGINS`, the CORS headers.",
      "",
      "**To try a protected route:** press *Authorize* and paste a room token (from `/api/auth`",
      "or `/api/identify`) or the server's `ADMIN_SECRET`.",
    ].join("\n"),
  },
  servers: [{ url: "/" }],
  tags: [
    { name: "Health" },
    { name: "Metrics", description: "Room activity and server load." },
    { name: "Authentication", description: "Sign-in against the users table. There is no password check." },
    { name: "Storage", description: "A room's Live storage in Liveblocks' typed JSON." },
    { name: "Rooms (admin)", description: "The room registry. Needs the admin secret." },
    { name: "Users (admin)", description: "The users table. Needs the admin secret." },
  ],
  paths: {
    "/health": {
      get: {
        tags: ["Health"],
        summary: "Liveness check",
        operationId: "getHealth",
        responses: {
          "200": ok("The server is up.", {
            type: "object",
            properties: { ok: { type: "boolean", const: true } },
            required: ["ok"],
          }),
        },
      },
    },
    "/metrics": {
      get: {
        tags: ["Metrics"],
        summary: "Room activity and server load",
        description:
          "Rates and saves cover the last complete seconds; `total` counts since the start. " +
          "The admin secret is needed only when `NODE_ENV=production`.",
        operationId: "getMetrics",
        security: [{}, ...adminOnly],
        parameters: [
          {
            name: "seconds",
            in: "query",
            description: "How far back to look.",
            schema: { type: "integer", minimum: 1, maximum: 60, default: 10 },
          },
        ],
        responses: {
          "200": ok("The metrics.", ref("Metrics")),
          "400": error("Invalid `seconds`."),
          ...adminErrors,
        },
      },
    },
    "/api/auth": {
      post: {
        tags: ["Authentication"],
        summary: "Get an access token for one room",
        description:
          "The token carries the user's permissions for the requested room, so the room registry is not consulted. " +
          "Seeded demo users: `alice`, `bob` (write `demo-*`), `carol` (read `demo-*`), `mallory` (write `private-*`).",
        operationId: "createAccessToken",
        requestBody: {
          required: true,
          content: json(ref("AuthRequest"), { room: "demo-1", user: "alice" }),
        },
        responses: {
          "200": tokenResponse,
          "400": error("Body is not a JSON object, the room id is invalid, or the user is missing."),
          "401": error("Unknown user."),
          "403": error("The user has no access to this room."),
          "413": tooLarge("8 KiB"),
          "500": internalError,
        },
      },
    },
    "/api/identify": {
      post: {
        tags: ["Authentication"],
        summary: "Get an identity token",
        description:
          "The token says who the user is and holds no permissions: each room's registry entry decides access. " +
          "With `ALLOW_ANY_USER=1` (never in production), a request that includes `info` may name any user.",
        operationId: "createIdentityToken",
        requestBody: {
          required: true,
          content: json(ref("IdentifyRequest"), { user: "alice" }),
        },
        responses: {
          "200": tokenResponse,
          "400": error("Body is not a JSON object, or the user is missing or invalid."),
          "401": error("Unknown user."),
          "413": tooLarge("8 KiB"),
          "500": internalError,
        },
      },
    },
    "/api/rooms/{roomId}/storage": {
      parameters: [storageRoomId],
      get: {
        tags: ["Storage"],
        summary: "Export a room's storage",
        description: "Needs a room token with read access, or the admin secret.",
        operationId: "getStorage",
        security: [{ roomToken: [] }, { adminSecret: [] }],
        responses: {
          "200": ok("The whole storage.", ref("Storage"), storageExample),
          "400": error("Invalid room id."),
          "401": error("Missing, invalid or expired token."),
          "403": error("No access to this room."),
          "500": internalError,
        },
      },
      post: {
        tags: ["Storage"],
        summary: "Replace a room's storage",
        description:
          "Needs a room token with write access, or the admin secret. **Replaces the whole storage**: " +
          "keys the body does not name are deleted. Connected clients receive the change.",
        operationId: "replaceStorage",
        security: [{ roomToken: [] }, { adminSecret: [] }],
        requestBody: { required: true, content: json(ref("Storage"), storageExample) },
        responses: {
          "200": ok("The storage after the import.", ref("Storage"), storageExample),
          "400": error("Invalid room id, or the body is not a valid LiveObject."),
          "401": error("Missing, invalid or expired token."),
          "403": error("No write access to this room."),
          "413": tooLarge("1 MiB"),
          "500": internalError,
        },
      },
    },
    "/api/rooms": {
      get: {
        tags: ["Rooms (admin)"],
        summary: "List rooms",
        description: "Pages in room id order.",
        operationId: "listRooms",
        security: adminOnly,
        parameters: [
          {
            name: "startingAfter",
            in: "query",
            description: "The `nextCursor` of the previous page.",
            schema: { type: "string" },
          },
          {
            name: "limit",
            in: "query",
            description: "Clamped to 1-1000. Anything that is not an integer means 100.",
            schema: { type: "integer", minimum: 1, maximum: 1000, default: 100 },
          },
        ],
        responses: { "200": ok("One page of rooms.", ref("RoomPage")), ...adminErrors },
      },
    },
    "/api/rooms/{roomId}": {
      parameters: [adminRoomId],
      get: {
        tags: ["Rooms (admin)"],
        summary: "Get a room",
        operationId: "getRoom",
        security: adminOnly,
        responses: {
          "200": ok("The room.", ref("Room")),
          "400": error("Invalid room id."),
          "404": error("No such room."),
          ...adminErrors,
        },
      },
      put: {
        tags: ["Rooms (admin)"],
        summary: "Create a room if missing",
        description: "An existing room is returned unchanged. The body is optional.",
        operationId: "ensureRoom",
        security: adminOnly,
        requestBody: {
          required: false,
          content: json(ref("RoomCreate"), {
            metadata: { title: "Demo room" },
            defaultAccesses: ["room:read"],
          }),
        },
        responses: {
          "200": ok("The room, created or existing.", ref("Room")),
          "400": error("Invalid room id or body."),
          "413": tooLarge("256 KiB"),
          ...adminErrors,
        },
      },
      patch: {
        tags: ["Rooms (admin)"],
        summary: "Update a room",
        description:
          "Merges `metadata` and `usersAccesses` (a `null` value removes that key) and replaces " +
          "`defaultAccesses`. Everyone connected is dropped, to reconnect under the new rules.",
        operationId: "updateRoom",
        security: adminOnly,
        requestBody: {
          required: true,
          content: json(ref("RoomUpdate"), { usersAccesses: { alice: ["room:write"], bob: null } }),
        },
        responses: {
          "200": ok("The updated room.", ref("Room")),
          "400": error("Invalid room id or body."),
          "404": error("No such room."),
          "413": tooLarge("256 KiB"),
          ...adminErrors,
        },
      },
      delete: {
        tags: ["Rooms (admin)"],
        summary: "Delete a room",
        description: "Drops its connections, its registry entry and its stored document. Cannot be undone.",
        operationId: "deleteRoom",
        security: adminOnly,
        responses: {
          "204": { description: "Deleted." },
          "400": error("Invalid room id."),
          "404": error("No such room."),
          "409": error("The room is already being deleted, or is still in use."),
          ...adminErrors,
        },
      },
    },
    "/api/users": {
      get: {
        tags: ["Users (admin)"],
        summary: "List users",
        description: "Every user, in id order.",
        operationId: "listUsers",
        security: adminOnly,
        responses: {
          "200": ok("The users.", {
            type: "object",
            properties: { data: { type: "array", items: ref("User") } },
            required: ["data"],
          }),
          ...adminErrors,
        },
      },
    },
    "/api/users/demo": {
      post: {
        tags: ["Users (admin)"],
        summary: "Create demo users",
        description:
          "Creates `user-01`, `user-02`, ... who may write in `demo-*` rooms and need no password. " +
          "Existing ones are left alone. Refused when `NODE_ENV=production`.",
        operationId: "createDemoUsers",
        security: adminOnly,
        requestBody: {
          required: false,
          content: json(
            {
              type: "object",
              properties: { count: { type: "integer", minimum: 1, maximum: 99, default: 20 } },
            },
            { count: 20 },
          ),
        },
        responses: {
          "200": ok("How many were created, and how many were already there.", {
            type: "object",
            properties: { added: { type: "integer" }, existing: { type: "integer" } },
            required: ["added", "existing"],
          }),
          "400": error("Invalid count or body."),
          "403": error("The server runs in production."),
          "413": tooLarge("256 KiB"),
          ...adminErrors,
        },
      },
    },
  },
  components: {
    securitySchemes: {
      roomToken: {
        type: "http",
        scheme: "bearer",
        bearerFormat: "JWT",
        description: "A token from `/api/auth` or `/api/identify`.",
      },
      adminSecret: { type: "http", scheme: "bearer", description: "The server's `ADMIN_SECRET`." },
    },
    schemas: {
      Metrics: {
        type: "object",
        properties: {
          windowSeconds: { type: "integer", description: "Less than asked for just after a start." },
          server: {
            type: "object",
            properties: {
              uptimeSeconds: { type: "integer" },
              openRooms: { type: "integer" },
              connections: { type: "integer" },
              cpuPercent: { type: "number", description: "Of one core." },
              memory: {
                type: "object",
                properties: { rssBytes: { type: "integer" }, heapUsedBytes: { type: "integer" } },
              },
              eventLoop: {
                type: "object",
                properties: {
                  busyPercent: { type: "number" },
                  maxDelayMs: { type: "number", description: "Longest time the server was held up." },
                },
              },
              ...activityProperties,
            },
          },
          rooms: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                connections: { type: "integer" },
                ...activityProperties,
              },
            },
          },
        },
        required: ["windowSeconds", "server", "rooms"],
      },
      Error: {
        type: "object",
        properties: { error: { type: "string" } },
        required: ["error"],
      },
      Token: {
        type: "object",
        properties: { token: { type: "string", description: "HS256 JWT." } },
        required: ["token"],
      },
      AuthRequest: {
        type: "object",
        properties: {
          room: { type: "string", pattern: "^[\\w:.-]{1,128}$" },
          user: { type: "string", description: "A user id from the users table." },
        },
        required: ["room", "user"],
      },
      IdentifyRequest: {
        type: "object",
        properties: {
          user: { type: "string" },
          info: {
            type: "object",
            description: "Only read with `ALLOW_ANY_USER=1`.",
            properties: {
              name: { type: "string" },
              color: {
                type: "string",
                pattern: "^#[0-9a-fA-F]{6}$",
                description: "A token with another color format is rejected when it is used.",
              },
              avatar: { type: "string", description: "An http(s) URL." },
            },
            required: ["name", "color"],
          },
        },
        required: ["user"],
      },
      Storage: {
        type: "object",
        description:
          "Liveblocks' typed JSON. The root is a LiveObject; nested nodes may be `LiveObject`, `LiveMap`, " +
          "`LiveList` (`data` is an array) or plain JSON.",
        properties: {
          liveblocksType: { type: "string", const: "LiveObject" },
          data: { type: "object", additionalProperties: true },
        },
        required: ["liveblocksType", "data"],
      },
      Accesses: {
        type: "array",
        maxItems: 16,
        items: { type: "string", minLength: 1, maxLength: 64 },
        description:
          "Permission strings. `room:write`/`*:write` grant write, `room:read`/`*:read` grant read; others are kept but grant nothing.",
      },
      Metadata: {
        type: "object",
        additionalProperties: {
          oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
        },
      },
      Room: {
        type: "object",
        properties: {
          id: { type: "string" },
          createdAt: { type: "string", format: "date-time" },
          lastConnectionAt: { type: ["string", "null"], format: "date-time" },
          metadata: ref("Metadata"),
          defaultAccesses: ref("Accesses"),
          usersAccesses: { type: "object", additionalProperties: ref("Accesses") },
        },
        required: ["id", "createdAt", "lastConnectionAt", "metadata", "defaultAccesses", "usersAccesses"],
      },
      User: {
        type: "object",
        properties: {
          id: { type: "string" },
          info: {
            type: "object",
            properties: {
              name: { type: "string" },
              color: { type: "string" },
              avatar: { type: "string" },
            },
            required: ["name", "color"],
          },
          perms: {
            type: "object",
            description: "Room id patterns to permission strings, e.g. `demo-*`.",
            additionalProperties: { type: "array", items: { type: "string" } },
          },
          roles: { type: "array", items: { type: "string" } },
        },
        required: ["id", "info", "perms", "roles"],
      },
      RoomPage: {
        type: "object",
        properties: {
          data: { type: "array", items: ref("Room") },
          nextCursor: { type: ["string", "null"], description: "`null` on the last page." },
        },
        required: ["data", "nextCursor"],
      },
      RoomCreate: {
        type: "object",
        properties: { metadata: ref("Metadata"), defaultAccesses: ref("Accesses") },
      },
      RoomUpdate: {
        type: "object",
        properties: {
          metadata: {
            type: "object",
            additionalProperties: {
              oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }, { type: "null" }],
            },
          },
          defaultAccesses: ref("Accesses"),
          usersAccesses: {
            type: "object",
            additionalProperties: { oneOf: [ref("Accesses"), { type: "null" }] },
          },
        },
      },
    },
  },
};
