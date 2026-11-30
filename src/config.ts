import "dotenv/config";

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function optional(name: string, fallback: string): string {
  return process.env[name] ?? fallback;
}

function flagEnabled(name: string, defaultValue: boolean): boolean {
  const val = process.env[name];
  if (val === undefined) return defaultValue;
  return val.toLowerCase() !== "false" && val !== "0";
}

export const config = {
  liftosaur: {
    apiKey: required("LIFTOSAUR_API_KEY"),
  },
  intervals: {
    enabled:
      flagEnabled("INTERVALS_ENABLED", true) &&
      !!(process.env.INTERVALS_API_KEY && process.env.INTERVALS_ATHLETE_ID),
    apiKey: process.env.INTERVALS_API_KEY ?? "",
    athleteId: process.env.INTERVALS_ATHLETE_ID ?? "",
  },
  strava: {
    enabled:
      flagEnabled("STRAVA_ENABLED", true) &&
      !!(process.env.STRAVA_CLIENT_ID && process.env.STRAVA_CLIENT_SECRET),
    clientId: process.env.STRAVA_CLIENT_ID ?? "",
    clientSecret: process.env.STRAVA_CLIENT_SECRET ?? "",
    /** API base URL override; empty uses StravaClient.DEFAULT_BASE_URL */
    apiBaseUrl: process.env.STRAVA_API_BASE_URL ?? "",
  },
  server: {
    port: parseInt(optional("PORT", "3000"), 10),
    baseUrl: optional("BASE_URL", "http://localhost:3000"),
    /** Secret token to protect the /sync and /status endpoints. Optional but recommended. */
    syncSecret: optional("SYNC_SECRET", ""),
  },
  db: {
    path: optional("DB_PATH", "sync-state.db"),
  },
  // TIMEZONE is kept for backwards compatibility; TZ is the standard variable
  // used by Node and most container runtimes.
  timezone: process.env.TIMEZONE ?? process.env.TZ,
  load: {
    enabled: flagEnabled("ENABLE_LOAD_CALCULATION", false),
    windowWeeks: (() => {
      const n = parseInt(optional("LOAD_WINDOW_WEEKS", "6"), 10);
      if (isNaN(n) || n <= 0) throw new Error(`Invalid LOAD_WINDOW_WEEKS: must be a positive integer`);
      return n;
    })(),
  },
};
