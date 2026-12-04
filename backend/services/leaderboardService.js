import { EventEmitter } from "events";

/**
 * Real-time leaderboard backed by a Redis sorted set per room.
 *
 * Score design (single ZADD, correct ordering in one read):
 *   score = totalmarks * 1e13 + (MAX_TS - achievedAtMs)
 * Higher marks win; ties break to whoever achieved the score EARLIER
 * (their smaller timestamp leaves a larger remainder). One ZREVRANGE
 * returns the ranked board in O(log N + limit) — sub-second for 500+
 * participants, versus the old Mongo find + in-memory sort per request.
 *
 * A tiny in-process emitter powers the SSE stream endpoint: every score
 * update broadcasts the fresh top-N to connected clients immediately.
 */
const MAX_TS = 9999999999999; // 13-digit ms epoch ceiling

export const scoreFor = (totalmarks, achievedAtMs) =>
  Number(totalmarks) * 1e13 + (MAX_TS - Number(achievedAtMs));

export const createLeaderboardService = ({ redis = null, topN = 100 } = {}) => {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);
  const keyFor = (roomId) => `leaderboard:${roomId}`;

  const recordScore = async ({ roomId, rollnumber, totalmarks, achievedAt = Date.now() }) => {
    if (!roomId || rollnumber === undefined || typeof totalmarks !== "number") {
      const error = new Error("roomId, rollnumber and numeric totalmarks are required.");
      error.statusCode = 400;
      throw error;
    }
    if (redis) {
      await redis.zadd(
        keyFor(roomId),
        scoreFor(totalmarks, achievedAt),
        String(rollnumber)
      );
    }
    const board = await getLeaderboard(roomId);
    emitter.emit(`leaderboard:${roomId}`, board);
    return board;
  };

  const getLeaderboard = async (roomId, limit = topN) => {
    if (!redis) return null; // caller falls back to Mongo
    const flat = await redis.zrevrange(keyFor(roomId), 0, limit - 1, "WITHSCORES");
    const board = [];
    for (let i = 0; i < flat.length; i += 2) {
      const score = Number(flat[i + 1]);
      board.push({
        rollnumber: flat[i],
        totalmarks: Math.floor(score / 1e13),
        rank: board.length + 1,
      });
    }
    return board;
  };

  /** Warm Redis from Mongo rows (used on first read / cache rebuild). */
  const warmFromRows = async (roomId, rows) => {
    if (!redis || !rows?.length) return;
    const args = [];
    for (const row of rows) {
      args.push(
        scoreFor(row.totalmarks, new Date(row.timestamp).getTime()),
        String(row.rollnumber)
      );
    }
    await redis.zadd(keyFor(roomId), ...args);
  };

  const subscribe = (roomId, listener) => {
    emitter.on(`leaderboard:${roomId}`, listener);
    return () => emitter.off(`leaderboard:${roomId}`, listener);
  };

  const participantCount = async (roomId) =>
    redis ? redis.zcard(keyFor(roomId)) : 0;

  return { recordScore, getLeaderboard, warmFromRows, subscribe, participantCount };
};

export default createLeaderboardService;
