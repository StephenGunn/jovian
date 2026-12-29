import type * as Party from "partykit/server";
import type { Message } from "../src/lib/types/multiplayer";

type AlienData = {
  country: string;
};

const IDLE_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
const SWEEP_INTERVAL_MS = 60 * 1000; // Check every minute

export default class Server implements Party.Server {
  private cachedRoomId: string | null = null;

  constructor(readonly room: Party.Room) {
    try {
      this.cachedRoomId = room.id;
    } catch {
      // room.id may throw if constructed in alarm context
    }
  }

  // Enable hibernation
  async getConnectionTags(
    connection: Party.Connection,
    ctx: Party.ConnectionContext
  ): Promise<string[]> {
    return [connection.id];
  }

  private getValidCountryCode(request: Party.Request): string {
    const countryCode = request.cf?.country;
    if (
      typeof countryCode === "string" &&
      countryCode.length === 2 &&
      /^[A-Z]{2}$/.test(countryCode)
    ) {
      return countryCode;
    }
    return "UNKNOWN";
  }

  private get isTankRoom(): boolean {
    const id = this.cachedRoomId ?? this.room.id;
    return id === "playground-tank";
  }

  private get entityPrefix(): string {
    return this.isTankRoom ? "fish:" : "alien:";
  }

  async ensureSweepAlarm() {
    const alarm = await this.room.storage.getAlarm();
    if (!alarm) {
      await this.room.storage.setAlarm(Date.now() + SWEEP_INTERVAL_MS);
    }
  }

  async onAlarm() {
    const now = Date.now();
    const prefix = this.entityPrefix;

    const activityEntries = await this.room.storage.list<number>({ prefix: "activity:" });
    const entityEntries = await this.room.storage.list<AlienData>({ prefix });

    const activeConnIds = new Set<string>();
    for (const conn of this.room.getConnections()) {
      activeConnIds.add(conn.id);
    }

    for (const [key] of entityEntries) {
      const connId = key.replace(prefix, "");
      const lastActivity = activityEntries.get(`activity:${connId}`);
      const isIdle = !lastActivity || (now - lastActivity) > IDLE_TIMEOUT_MS;
      const isOrphaned = !activeConnIds.has(connId);

      if (isIdle || isOrphaned) {
        await this.room.storage.delete(key);
        await this.room.storage.delete(`activity:${connId}`);

        for (const conn of this.room.getConnections()) {
          if (conn.id === connId) {
            conn.close();
            break;
          }
        }

        this.room.broadcast(
          JSON.stringify({
            type: "remove",
            [this.isTankRoom ? "fishId" : "alienId"]: connId
          })
        );
      }
    }

    if (entityEntries.size > 0) {
      await this.room.storage.setAlarm(Date.now() + SWEEP_INTERVAL_MS);
    }
  }

  async onConnect(conn: Party.Connection, ctx: Party.ConnectionContext) {
    const alien: AlienData = {
      country: this.getValidCountryCode(ctx.request)
    };
    await this.room.storage.put(`alien:${conn.id}`, alien);
    await this.room.storage.put(`activity:${conn.id}`, Date.now());
    await this.ensureSweepAlarm();

    const alienEntries = await this.room.storage.list<AlienData>({ prefix: "alien:" });
    const currentEntities = Array.from(alienEntries.entries()).map(([key, data]) => ({
      id: key.replace("alien:", ""),
      ...data
    }));

    conn.send(
      JSON.stringify({
        type: "init",
        [this.isTankRoom ? "fish" : "aliens"]: currentEntities
      })
    );

    this.room.broadcast(
      JSON.stringify({
        type: this.isTankRoom ? "new_fish" : "new_alien",
        id: conn.id,
        country: alien.country
      }),
      [conn.id]
    );
  }

  async onMessage(messageStr: string, sender: Party.Connection) {
    try {
      const message = JSON.parse(messageStr) as any;

      if (message.type === "ping") {
        await this.room.storage.put(`activity:${sender.id}`, Date.now());
        return;
      }

      await this.room.storage.put(`activity:${sender.id}`, Date.now());

      if (message.type === "waypoint") {
        this.room.broadcast(
          JSON.stringify({
            type: "waypoint",
            alienId: sender.id,
            x: message.x,
            y: message.y
          }),
          [sender.id]
        );
      } else if (message.type === "fish_move") {
        this.room.broadcast(
          JSON.stringify({
            type: "fish_move",
            fishId: sender.id,
            x: message.x,
            y: message.y
          }),
          [sender.id]
        );
      }
    } catch (e) {
      console.error("Error processing message:", e);
    }
  }

  async onClose(conn: Party.Connection) {
    await this.room.storage.delete(`alien:${conn.id}`);
    await this.room.storage.delete(`activity:${conn.id}`);

    this.room.broadcast(
      JSON.stringify({
        type: "remove",
        [this.isTankRoom ? "fishId" : "alienId"]: conn.id
      }),
      [conn.id]
    );
  }

  async onRequest(req: Party.Request) {
    const url = new URL(req.url);

    if (url.pathname.endsWith("/flush") && req.method === "POST") {
      const prefix = this.entityPrefix;
      const entries = await this.room.storage.list({ prefix });
      const activityEntries = await this.room.storage.list({ prefix: "activity:" });
      await this.room.storage.delete([...entries.keys(), ...activityEntries.keys()]);

      let kicked = 0;
      for (const conn of this.room.getConnections()) {
        conn.close();
        kicked++;
      }

      return new Response(`Flushed ${entries.size} stored, kicked ${kicked} active`, { status: 200 });
    }

    return new Response("Not found", { status: 404 });
  }
}

Server satisfies Party.Worker;
