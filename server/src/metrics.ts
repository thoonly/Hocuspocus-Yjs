import { type EventLoopUtilization, monitorEventLoopDelay, performance } from "node:perf_hooks";
import type { Extension, Hocuspocus } from "@hocuspocus/server";

/**
 * What each room costs, and how the server copes: `GET /metrics`, for tuning the client flush and
 * throttle settings and the server's `debounce`.
 *
 * Activity is counted in one-second buckets kept for `MAX_WINDOW_SECONDS`, so a report covers the
 * last complete seconds and any number of readers can ask without disturbing each other.
 */

export const MAX_WINDOW_SECONDS = 60;
export const DEFAULT_WINDOW_SECONDS = 10;

interface Activity {
  updates: number;
  updateBytes: number;
  maxUpdateBytes: number;
  presence: number;
  saves: number;
  failedSaves: number;
  saveMs: number;
  maxSaveMs: number;
  savedBytes: number;
}

interface Load {
  /** Wall time the sample covers. */
  ms: number;
  cpuMs: number;
  busyMs: number;
  maxDelayMs: number;
}

const noActivity = (): Activity => ({
  updates: 0,
  updateBytes: 0,
  maxUpdateBytes: 0,
  presence: 0,
  saves: 0,
  failedSaves: 0,
  saveMs: 0,
  maxSaveMs: 0,
  savedBytes: 0,
});

/** Adds `from` to `into`: `max...` fields keep the larger value, the rest are summed. */
function add(into: Activity, from: Partial<Activity>) {
  for (const key of Object.keys(from) as (keyof Activity)[]) {
    into[key] = key.startsWith("max") ? Math.max(into[key], from[key]!) : into[key] + from[key]!;
  }
}

const round = (n: number, digits = 1) => Number(n.toFixed(digits));
const average = (sum: number, count: number, digits = 1) => (count ? round(sum / count, digits) : 0);

class RoomActivity {
  readonly total = noActivity();
  private buckets: { second: number; activity: Activity }[] = [];

  record(second: number, activity: Partial<Activity>) {
    let bucket = this.buckets.at(-1);
    if (bucket?.second !== second) {
      bucket = { second, activity: noActivity() };
      this.buckets.push(bucket);
      this.prune(second);
    }
    add(bucket.activity, activity);
    add(this.total, activity);
  }

  /** Forgets buckets no window can reach any more. True when none are left. */
  prune(second: number): boolean {
    while (this.buckets.length > 0 && this.buckets[0]!.second < second - MAX_WINDOW_SECONDS) {
      this.buckets.shift();
    }
    return this.buckets.length === 0;
  }

  /** The `seconds` complete seconds before `second`. */
  window(second: number, seconds: number): Activity {
    const sum = noActivity();
    for (const bucket of this.buckets) {
      if (bucket.second >= second - seconds && bucket.second < second) add(sum, bucket.activity);
    }
    return sum;
  }
}

function describeActivity(activity: Activity, seconds: number, total: Activity) {
  return {
    storage: {
      updatesPerSecond: round(activity.updates / seconds),
      bytesPerSecond: round(activity.updateBytes / seconds),
      averageBytes: average(activity.updateBytes, activity.updates),
      maxBytes: activity.maxUpdateBytes,
    },
    presence: { messagesPerSecond: round(activity.presence / seconds) },
    saves: {
      count: activity.saves,
      failed: activity.failedSaves,
      averageMs: average(activity.saveMs, activity.saves, 2),
      maxMs: round(activity.maxSaveMs, 2),
      averageBytes: average(activity.savedBytes, activity.saves),
    },
    total: {
      updates: total.updates,
      updateBytes: total.updateBytes,
      presenceMessages: total.presence,
      saves: total.saves,
      failedSaves: total.failedSaves,
    },
  };
}

export class Metrics {
  private readonly startedAt = performance.now();
  private readonly rooms = new Map<string, RoomActivity>();
  private readonly all = new RoomActivity();
  private loads: Load[] = [];

  private second() {
    return Math.floor((performance.now() - this.startedAt) / 1000);
  }

  private record(roomId: string, activity: Partial<Activity>) {
    const second = this.second();
    let room = this.rooms.get(roomId);
    if (!room) this.rooms.set(roomId, (room = new RoomActivity()));
    room.record(second, activity);
    this.all.record(second, activity);
  }

  storageUpdated(roomId: string, bytes: number) {
    this.record(roomId, { updates: 1, updateBytes: bytes, maxUpdateBytes: bytes });
  }

  presenceReceived(roomId: string) {
    this.record(roomId, { presence: 1 });
  }

  saved(roomId: string, ms: number, bytes: number) {
    this.record(roomId, { saves: 1, saveMs: ms, maxSaveMs: ms, savedBytes: bytes });
  }

  saveFailed(roomId: string) {
    this.record(roomId, { failedSaves: 1 });
  }

  /** Once a second: store the process load, and forget closed rooms that have gone quiet. */
  sampled(load: Load, instance: Hocuspocus) {
    this.loads.push(load);
    if (this.loads.length > MAX_WINDOW_SECONDS) this.loads.shift();
    const second = this.second();
    for (const [roomId, room] of this.rooms) {
      if (room.prune(second) && !instance.documents.has(roomId)) this.rooms.delete(roomId);
    }
  }

  report(instance: Hocuspocus, requestedSeconds: number) {
    const second = this.second();
    // Just after a start there is less than the requested window to look back on.
    const seconds = Math.max(1, Math.min(requestedSeconds, second));
    const loads = this.loads.slice(-seconds);
    const sum = (key: keyof Load) => loads.reduce((n, load) => n + load[key], 0);
    const percent = (ms: number) => average(ms * 100, sum("ms"));
    const memory = process.memoryUsage();
    const idle = new RoomActivity();
    const roomIds = new Set([...instance.documents.keys(), ...this.rooms.keys()]);

    return {
      windowSeconds: seconds,
      server: {
        uptimeSeconds: second,
        openRooms: instance.documents.size,
        connections: [...instance.documents.values()].reduce((n, doc) => n + doc.getConnectionsCount(), 0),
        cpuPercent: percent(sum("cpuMs")),
        memory: { rssBytes: memory.rss, heapUsedBytes: memory.heapUsed },
        eventLoop: {
          busyPercent: percent(sum("busyMs")),
          maxDelayMs: round(Math.max(0, ...loads.map((load) => load.maxDelayMs))),
        },
        ...describeActivity(this.all.window(second, seconds), seconds, this.all.total),
      },
      rooms: [...roomIds].sort().map((roomId) => {
        const room = this.rooms.get(roomId) ?? idle;
        return {
          id: roomId,
          connections: instance.documents.get(roomId)?.getConnectionsCount() ?? 0,
          ...describeActivity(room.window(second, seconds), seconds, room.total),
        };
      }),
    };
  }
}

const DELAY_RESOLUTION_MS = 10;

/** Feeds `metrics`. Saves are not seen from here: the SQLite extension reports those itself. */
export function metricsExtension(metrics: Metrics): Extension {
  const delay = monitorEventLoopDelay({ resolution: DELAY_RESOLUTION_MS });
  let timer: NodeJS.Timeout | undefined;

  return {
    extensionName: "metrics",

    async onListen({ instance }) {
      let at = performance.now();
      let cpu = process.cpuUsage();
      let loop: EventLoopUtilization = performance.eventLoopUtilization();
      delay.enable();
      timer = setInterval(() => {
        const now = performance.now();
        const used = process.cpuUsage(cpu);
        metrics.sampled(
          {
            ms: now - at,
            cpuMs: (used.user + used.system) / 1000,
            busyMs: performance.eventLoopUtilization(loop).active,
            // The histogram holds the time between ticks of a timer, so take its period off.
            maxDelayMs: delay.count === 0 ? 0 : Math.max(0, delay.max / 1e6 - DELAY_RESOLUTION_MS),
          },
          instance,
        );
        at = now;
        cpu = process.cpuUsage();
        loop = performance.eventLoopUtilization();
        delay.reset();
      }, 1000);
      timer.unref();
    },

    // Every change to a room's document, from clients or the server. Loading it is not one.
    async onChange({ documentName, update }) {
      metrics.storageUpdated(documentName, update.byteLength);
    },

    // `connection` is missing when the server itself clears the presence of someone who left.
    async onAwarenessUpdate({ documentName, connection }) {
      if (connection) metrics.presenceReceived(documentName);
    },

    async onDestroy() {
      clearInterval(timer);
      delay.disable();
    },
  };
}
