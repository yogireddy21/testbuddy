// controllers/resultsController.js
// import ExamResults from '../models/ExamResults.js';
// import ExamResults from "../models/ResultsSchema";
import ExamResults from "../models/ExamResults.js";
import ExamRes from "../models/ExamResults.js";
import { getServices } from "../services/index.js";
export const saveResults = async (req, res) => {
    const { roomId, rollnumber, totalmarks } = req.body;

    try {
        // Find the existing record for the room
        let examResults = await ExamResults.findOne({ roomId });

        if (examResults) {
            // Check if the rollnumber already exists
            const existingResult = examResults.results.find(
                result => result.rollnumber === rollnumber
            );

            if (existingResult) {
                // Update the existing result
                existingResult.totalmarks = totalmarks;
            } else {
                // Add a new result
                examResults.results.push({ rollnumber, totalmarks });
            }
        } else {
            // Create a new record for the room
            examResults = new ExamResults({
                roomId,
                results: [{ rollnumber, totalmarks }],
            });
        }

        await examResults.save();

        // Real-time leaderboard: one Redis ZADD per score, then SSE
        // subscribers for this room receive the fresh board immediately.
        // Failure here must not fail the save — Mongo remains the truth.
        try {
            const leaderboard = getServices()?.leaderboardService;
            if (leaderboard) {
                await leaderboard.recordScore({ roomId, rollnumber, totalmarks });
            }
        } catch (leaderboardError) {
            console.error(`logName=leaderboardUpdateFailed, roomId=${roomId}, error=${leaderboardError.message}`);
        }

        res.status(200).json({ message: 'Results saved successfully!' });
    } catch (error) {
        res.status(500).json({ error: 'An error occurred while saving results.' });
    }
};

export const getLeaderboard = async (req, res) => {
    const { roomId } = req.params;

    try {
        // Fast path: Redis sorted set (one ZREVRANGE). Falls through to
        // Mongo on a cold cache and warms Redis for the next read.
        const leaderboard = getServices()?.leaderboardService;
        if (leaderboard) {
            const cached = await leaderboard.getLeaderboard(roomId);
            if (cached && cached.length > 0) {
                return res.status(200).json({ results: cached, source: 'redis' });
            }
        }

        const examResults = await ExamRes.findOne({ roomId });

        if (examResults) {
            // Sort the results by total marks (descending) and timestamp (ascending)
            const sortedResults = examResults.results.sort((a, b) => {
                if (b.totalmarks !== a.totalmarks) {
                    return b.totalmarks - a.totalmarks;
                }
                return new Date(a.timestamp) - new Date(b.timestamp);
            });

            try {
                await getServices()?.leaderboardService?.warmFromRows(roomId, sortedResults);
            } catch (warmError) {
                console.error(`logName=leaderboardWarmFailed, roomId=${roomId}, error=${warmError.message}`);
            }

            res.status(200).json({ results: sortedResults, source: 'mongo' });
        } else {
            res.status(404).json({ message: "Room not found" });
        }
    } catch (error) {
        res.status(500).json({ error: "An error occurred while fetching the leaderboard." });
    }
};
