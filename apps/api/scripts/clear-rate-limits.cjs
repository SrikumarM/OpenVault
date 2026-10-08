/* Clears login and step-up rate-limit counters in the TEST Redis so a long browser run does not trip them. */
const fs = require("node:fs");
const path = require("node:path");
const file = path.join(__dirname, "..", ".env.test");
const url = process.env.REDIS_URL || fs.readFileSync(file, "utf8").split(/\r?\n/).map((l) => l.match(/^REDIS_URL=(.*)$/)).find(Boolean)?.[1];
if (!url) throw new Error("REDIS_URL is required");
const Redis = require("ioredis");
const redis = new Redis(url);
redis
  .keys("*login*")
  .then(async (keys) => [...keys, ...(await redis.keys("*stepup*"))])
  .then((keys) => (keys.length ? redis.del(...keys) : 0))
  .then(() => redis.disconnect());
