import express from "express";
import mongoose from "mongoose";
import cors from "cors";
import dotenv from "dotenv";
import router from "./routes/auth.route.js";
import submissionRouter from "./routes/submission.route.js";
import bodyParser from "body-parser";
import {
  compilethecode,
  fullstat_controller,
  sample_question,
} from "./controllers/compiler.controller.js";
import env, { validateEnv } from "./config/env.js";
import { connectPostgres, closePostgres } from "./config/postgres.js";
import { connectRedis, closeRedis } from "./config/redis.js";
import { initServices } from "./services/index.js";

dotenv.config();
validateEnv();

//express
const app = express();
app.use(express.json());
app.use(bodyParser.urlencoded({ extended: true }));
app.use(bodyParser.json());
app.use(
  cors({
    origin: ["https://testbuddy-frontend.vercel.app", "http://localhost:5173"],
    methods: ["POST", "GET", "PATCH"],
    credentials: true,
  })
);

app.get("/", (req, res) => {
  return res.status(200).send("Welcome to MERN stack Project");
});
app.get("/health", (req, res) => {
  res.status(200).json({ success: true, message: "TestBuddy API is running" });
});
const PORT = env.port;

// Auth routes
app.use("/api/user", router);

// Async submission queue (Postgres job states + RabbitMQ workers)
app.use("/api/submissions", submissionRouter);

// Endpoint to fetch question and test cases
app.get("/api/question", sample_question);

// Route to compile and run code (legacy synchronous path, kept for "Run")
app.post("/api/user/compilecode", compilethecode);

// Route to get full statistics of the compiler
app.get("/fullStat", fullstat_controller);

let server = null;

const start = async () => {
  await mongoose.connect(env.mongoUrl);
  console.log("App connected to database");

  // Optional durable/async infrastructure. Each fails fast when enabled
  // but unreachable; all are off by default so the legacy app still boots
  // with only Mongo configured.
  await connectPostgres();
  await connectRedis();
  await initServices();

  server = app.listen(PORT, () => {
    console.log(`App is listening to port: ${PORT}`);
  });
};

const shutdown = async (signal) => {
  console.log(`logName=serverShuttingDown, signal=${signal}`);
  try {
    if (server) await new Promise((resolve) => server.close(resolve));
    await closePostgres();
    await closeRedis();
    await mongoose.disconnect();
    process.exit(0);
  } catch (err) {
    console.error(`logName=serverShutdownFailed, error=${err.message}`);
    process.exit(1);
  }
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

start().catch((error) => {
  console.error(`logName=serverStartFailed, error=${error.message}`);
  process.exit(1);
});

export default app;
