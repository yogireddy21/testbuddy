import { getServices } from "../services/index.js";

/**
 * GET /api/user/leaderboard/:roomId/stream — Server-Sent Events.
 * Pushes the full top-N board on every score change for the room, so
 * 500+ spectators get sub-second updates without polling the API.
 * Heartbeat comments every 25s keep proxies from closing idle streams.
 */
export const streamLeaderboard = async (req, res) => {
  const { roomId } = req.params;
  const leaderboard = getServices()?.leaderboardService;
  if (!leaderboard) {
    return res.status(503).json({ error: "Leaderboard service unavailable." });
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  const send = (board) => {
    res.write(`event: leaderboard\ndata: ${JSON.stringify({ roomId, results: board })}\n\n`);
  };

  try {
    const current = await leaderboard.getLeaderboard(roomId);
    if (current) send(current);
  } catch (err) {
    console.error(`logName=leaderboardStreamInitFailed, roomId=${roomId}, error=${err.message}`);
  }

  const unsubscribe = leaderboard.subscribe(roomId, send);
  const heartbeat = setInterval(() => res.write(": heartbeat\n\n"), 25000);

  req.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
};

export default streamLeaderboard;
