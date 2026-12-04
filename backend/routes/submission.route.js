import express from "express";
import {
  createSubmission,
  getSubmission,
  replaySubmission,
  getQueueHealth,
} from "../controllers/submission.controller.js";

const router = express.Router();

router.post("/", createSubmission);
router.get("/health/queues", getQueueHealth);
router.get("/:jobId", getSubmission);
router.post("/:jobId/replay", replaySubmission);

export default router;
