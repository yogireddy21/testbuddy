import Redis from "ioredis";
import env from "./env.js";

let redisClient = null;

export const isRedisEnabled = () => env.redisEnabled;

export const createRedisClient = () => {
  if (env.redisUrl) return new Redis(env.redisUrl, { maxRetriesPerRequest: null });
  return new Redis({
    host: env.redisHost,
    port: env.redisPort,
    password: env.redisPassword || undefined,
    maxRetriesPerRequest: null,
  });
};

export const connectRedis = async () => {
  if (!isRedisEnabled()) {
    console.log("logName=redisDisabled, leaderboard=mongoFallback");
    return null;
  }
  redisClient = createRedisClient();
  await redisClient.ping();
  console.log("logName=redisConnected");
  return redisClient;
};

export const getRedisClient = () => redisClient;

export const closeRedis = async () => {
  if (!redisClient) return;
  await redisClient.quit();
  redisClient = null;
};
