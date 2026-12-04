import pg from "pg";
import env from "./env.js";
import SCHEMA_SQL from "../db/postgres/schema.js";

const { Pool } = pg;
let pool = null;

export const isPostgresEnabled = () => env.postgresEnabled;

export const buildPoolConfig = () =>
  env.postgresUrl
    ? { connectionString: env.postgresUrl, max: env.pgPoolMax }
    : {
        host: env.pgHost,
        port: env.pgPort,
        database: env.pgDatabase,
        user: env.pgUser,
        password: env.pgPassword,
        max: env.pgPoolMax,
      };

export const createPostgresPool = (config = buildPoolConfig()) =>
  new Pool(config);

export const initPostgresSchema = async (targetPool) => {
  await targetPool.query(SCHEMA_SQL);
  console.log("logName=postgresSchemaReady");
};

/** Fail-fast when enabled; returns null (feature off) when disabled. */
export const connectPostgres = async () => {
  if (!isPostgresEnabled()) {
    console.log("logName=postgresDisabled, mode=mongoOnlySubmissions");
    return null;
  }
  pool = createPostgresPool();
  try {
    await pool.query("SELECT 1");
    await initPostgresSchema(pool);
    console.log(
      `logName=postgresConnected, database=${env.pgDatabase}, poolMax=${env.pgPoolMax}`
    );
    return pool;
  } catch (err) {
    console.error(`logName=postgresConnectionFailed, error=${err.message}`);
    throw err;
  }
};

export const getPostgresPool = () => pool;

export const closePostgres = async () => {
  if (!pool) return;
  await pool.end();
  pool = null;
};
