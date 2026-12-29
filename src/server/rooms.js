// Room registry and quotas (RFC 001 §9).
//
// Who is connected is in memory only. Which rooms exist, who may join them, and
// their sealed updates outlive that when there is a store (see store.js). There
// is no Yjs document either way — the relay cannot build one, because it only
// ever sees ciphertext.
//
// The quotas are load-bearing rather than hardening. An authenticated WebSocket
// fan-out service is a general-purpose message bus, and it will be found and
// used as one. Every limit below refuses with a named reason instead of dropping
// silently, so an honest client can tell a quota from a bug.

export const LIMITS = {
  peersPerRoom: 8,

  // The first sync frame a peer sends carries the *entire* document, so this
  // scales with project size, not with edit size. 1 MiB looked generous and was
  // not: a 115-file project produced a frame well past it, the relay closed the
  // sender, it reconnected, and the two peers never finished syncing.
  //
  // Chunking the initial sync is the real fix and needs a protocol change; until
  // then this has to comfortably exceed a realistic project's text.
  maxFrameBytes: 32 * 1024 * 1024,

  framesPerSecond: 200,
  frameBurst: 1000,

  // Refill rate for sustained traffic, kept modest...
  bytesPerSecond: 4 * 1024 * 1024,
  // ...but the bucket has to be deep enough to admit one maximum-size frame, or
  // a legitimate initial sync is refused no matter how long the peer waits.
  byteBurst: 32 * 1024 * 1024,

  roomsPerUser: 20,
  connectionsPerUser: 10,
  idleRoomTtlMs: 10 * 60 * 1000,
};

export class Rooms {
  constructor(limits = LIMITS, store = null) {
    this.limits = limits;
    this.store = store;
    // "owner/session" -> { owner, session, conns:Set, allow:Set|null, stored:boolean, reaper }
    this.rooms = new Map();
    this.byUser = new Map(); // username -> Set<conn>
  }

  static id(owner, session) {
    return `${owner}/${session}`;
  }

  // A stored room exists whether or not anyone is in it. That is what lets a
  // guest back in after a relay restart while the owner is away.
  get(owner, session) {
    const live = this.rooms.get(Rooms.id(owner, session));
    if (live) return live;
    const saved = this.store?.loadRoom(owner, session);
    return saved ? this._add({ owner, session, allow: saved.allow, stored: true }) : undefined;
  }

  _add({ owner, session, allow, stored }) {
    const room = {
      owner,
      session,
      conns: new Set(),
      allow: allow ? new Set(allow) : null,
      stored,
      reaper: null,
    };
    this.rooms.set(Rooms.id(owner, session), room);
    return room;
  }

  countRoomsOwnedBy(username) {
    let n = 0;
    for (const room of this.rooms.values()) if (room.owner === username) n++;
    return n;
  }

  connectionsFor(username) {
    return this.byUser.get(username)?.size ?? 0;
  }

  // Only the namespace owner may create a room under their own name; that makes
  // the namespace self-policing without a reservation system.
  create({ owner, session, allow }) {
    const room = this.get(owner, session);
    if (room) {
      if (allow) this.setAllow(room, allow);
      clearTimeout(room.reaper);
      room.reaper = null;
      return room;
    }
    const stored = this.store?.saveRoom({ owner, session, allow }) ?? false;
    return this._add({ owner, session, allow, stored });
  }

  // null lifts the restriction.
  setAllow(room, allow) {
    room.allow = allow ? new Set(allow) : null;
    if (room.stored) this.store.saveRoom(room);
  }

  // The sealed log this store id names, or null if there is none to use. Only the
  // owner can start one; a guest can use one whose id they can derive.
  openLog(room, storeId, { create = false } = {}) {
    if (!room.stored) return null;
    return this.store.openLog(room.owner, room.session, storeId, { create });
  }

  // Returns null if stored, or the reason it was not.
  appendTo(room, log, frame) {
    if (this._overStorageLimit(room, frame.length)) return 'storedBytesPerRoom';
    log.append(frame);
    return null;
  }

  compactLog(room, log, covered, frame) {
    // The old entries and the replacement coexist briefly, so only the size of
    // the replacement counts here.
    if (frame.length > this.store.limits.bytesPerRoom) return 'storedBytesPerRoom';
    log.compact(covered, frame);
    return null;
  }

  _overStorageLimit(room, extra) {
    const used = this.store.roomBytes(room.owner, room.session);
    return used + extra > this.store.limits.bytesPerRoom;
  }

  attach(room, conn) {
    room.conns.add(conn);
    clearTimeout(room.reaper);
    room.reaper = null;
    if (!this.byUser.has(conn.username)) this.byUser.set(conn.username, new Set());
    this.byUser.get(conn.username).add(conn);
  }

  detach(room, conn) {
    room.conns.delete(conn);
    const userConns = this.byUser.get(conn.username);
    userConns?.delete(conn);
    if (userConns && userConns.size === 0) this.byUser.delete(conn.username);

    // Once empty, the room is dropped from memory after a grace period. A stored
    // room is loaded again when someone returns; an unstored one is gone, and the
    // next peer to connect re-seeds from its own disk.
    if (room.conns.size === 0 && !room.reaper) {
      if (room.stored) this.store.touch(room.owner, room.session);
      room.reaper = setTimeout(() => {
        if (room.conns.size === 0) this.rooms.delete(Rooms.id(room.owner, room.session));
      }, this.limits.idleRoomTtlMs);
      room.reaper.unref?.();
    }
  }

  peerNames(room, except) {
    const names = new Set();
    for (const conn of room.conns) if (conn !== except) names.add(conn.username);
    return [...names];
  }

  // Metadata only. Deliberately no file names, no counts of files, nothing
  // derived from frame payloads — the relay cannot see them, and a dashboard
  // must not imply otherwise.
  snapshot(forUsername) {
    const out = [];
    for (const room of this.rooms.values()) {
      const peers = [...room.conns];
      const involved = room.owner === forUsername || peers.some((c) => c.username === forUsername);
      if (!involved) continue;
      out.push({
        id: Rooms.id(room.owner, room.session),
        owner: room.owner,
        session: room.session,
        allow: room.allow ? [...room.allow] : null,
        peerCount: peers.length,
        peers: peers.map((c) => ({
          username: c.username,
          joinedAt: c.joinedAt,
          bytesIn: c.bytesIn,
          bytesOut: c.bytesOut,
          frames: c.frames,
          lastActiveAt: c.lastActiveAt,
        })),
      });
    }
    return out.sort((a, b) => b.peerCount - a.peerCount || a.id.localeCompare(b.id));
  }
}

// Token bucket, refilled continuously. Separate buckets for frame count and byte
// volume, because a client can abuse either dimension independently.
export class RateLimiter {
  constructor(limits = LIMITS) {
    this.limits = limits;
    this.byteCapacity = limits.byteBurst ?? limits.bytesPerSecond;
    this.frames = limits.frameBurst;
    this.bytes = this.byteCapacity;
    this.last = Date.now();
  }

  // Returns null if allowed, or the name of the limit that was hit.
  check(frameBytes) {
    const now = Date.now();
    const elapsed = (now - this.last) / 1000;
    this.last = now;
    this.frames = Math.min(
      this.limits.frameBurst,
      this.frames + elapsed * this.limits.framesPerSecond,
    );
    this.bytes = Math.min(this.byteCapacity, this.bytes + elapsed * this.limits.bytesPerSecond);
    if (frameBytes > this.limits.maxFrameBytes) return 'maxFrameBytes';
    if (this.frames < 1) return 'framesPerSecond';
    if (this.bytes < frameBytes) return 'bytesPerSecond';
    this.frames -= 1;
    this.bytes -= frameBytes;
    return null;
  }
}
