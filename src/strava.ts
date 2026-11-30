export interface StravaTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number; // unix seconds
}

/** One performed set in a Strava JSON weight-training upload. */
export interface StravaSet {
  /** FIT exercise name, e.g. "BARBELL_BACK_SQUAT" */
  exercise_type: string;
  repetitions?: number;
  /** Weight in kilograms; omitted for bodyweight and assisted work */
  weight?: number;
  /** Duration in seconds, for timed exercises */
  duration?: number;
}

export interface StravaUploadParams {
  name: string;
  description?: string;
  /** Idempotency key; Strava rejects a repeat upload as a duplicate */
  externalId: string;
  /** ISO 8601 UTC timestamp, e.g. "2026-08-12T10:34:28Z" */
  startTime: string;
  /** Athlete's local UTC offset in seconds, e.g. -14400 for EDT */
  utcOffset: number;
  /** Total duration in seconds */
  elapsedTime: number;
  sets: StravaSet[];
}

/**
 * Strava's upload status object, polled until `activityId` or `error` is set.
 *
 * Strava ids may be 64-bit, beyond Number.MAX_SAFE_INTEGER, so both ids are
 * kept as strings and never pass through a JS number (see parseUploadStatus).
 */
interface StravaUploadStatus {
  id: string;
  status?: string;
  error?: string | null;
  activityId?: string;
}

/**
 * Parse an upload status response body without rounding its ids.
 *
 * The upload id comes from `id_str`. `activity_id` has no string variant, so
 * its digits are read from the raw body: JSON.parse would round a 64-bit id.
 */
function parseUploadStatus(body: string): StravaUploadStatus {
  const raw = JSON.parse(body) as {
    id: number;
    id_str?: string;
    status?: string;
    error?: string | null;
  };
  const activityId = /"activity_id"\s*:\s*(\d+)/.exec(body)?.[1];
  return {
    id: raw.id_str ?? String(raw.id),
    status: raw.status,
    error: raw.error,
    activityId,
  };
}

export class StravaConflictError extends Error {
  /** Id of the activity the upload duplicated, when Strava reports one */
  readonly activityId?: string;

  constructor(activityId?: string) {
    super(
      activityId
        ? `Activity already exists in Strava (activity ${activityId})`
        : "Activity already exists in Strava"
    );
    this.name = "StravaConflictError";
    this.activityId = activityId;
  }
}

export class StravaClient {
  /**
   * Strava is moving the API to https://api-v3.strava.com, available from
   * 2027-01-04; override with the `baseUrl` option (STRAVA_API_BASE_URL).
   */
  static readonly DEFAULT_BASE_URL = "https://www.strava.com/api/v3";
  private static readonly TOKEN_URL = "https://www.strava.com/api/v3/oauth/token";

  private tokens: StravaTokens;
  private readonly baseUrl: string;
  private readonly pollIntervalMs: number;
  private readonly maxPollAttempts: number;

  constructor(
    private readonly clientId: string,
    private readonly clientSecret: string,
    tokens: StravaTokens,
    private readonly onTokensRefreshed: (tokens: StravaTokens) => void,
    options: { baseUrl?: string; pollIntervalMs?: number; maxPollAttempts?: number } = {}
  ) {
    this.tokens = tokens;
    this.baseUrl = (options.baseUrl || StravaClient.DEFAULT_BASE_URL).replace(/\/+$/, "");
    // Strava's mean processing time is under 2s; poll every second, give up at ~30s.
    this.pollIntervalMs = options.pollIntervalMs ?? 1000;
    this.maxPollAttempts = options.maxPollAttempts ?? 30;
  }

  /** Build the authorization URL to start the OAuth flow */
  static authorizationUrl(clientId: string, redirectUri: string): string {
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      approval_prompt: "auto",
      scope: "activity:write",
    });
    return `https://www.strava.com/oauth/authorize?${params}`;
  }

  /** Exchange an authorization code for tokens (initial OAuth handshake) */
  static async exchangeCode(
    clientId: string,
    clientSecret: string,
    code: string
  ): Promise<StravaTokens> {
    const response = await fetch(StravaClient.TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        grant_type: "authorization_code",
      }),
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Strava token exchange failed ${response.status}: ${body}`);
    }

    const data = (await response.json()) as {
      access_token: string;
      refresh_token: string;
      expires_at: number;
    };

    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: data.expires_at,
    };
  }

  private async refreshIfNeeded(): Promise<void> {
    // Refresh 60 seconds before expiry
    if (Date.now() / 1000 < this.tokens.expiresAt - 60) return;

    const response = await fetch(StravaClient.TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: this.clientId,
        client_secret: this.clientSecret,
        refresh_token: this.tokens.refreshToken,
        grant_type: "refresh_token",
      }),
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Strava token refresh failed ${response.status}: ${body}`);
    }

    const data = (await response.json()) as {
      access_token: string;
      refresh_token: string;
      expires_at: number;
    };

    this.tokens = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: data.expires_at,
    };

    this.onTokensRefreshed(this.tokens);
  }

  /**
   * Upload a strength workout with per-set data via the JSON upload format.
   *
   * Uploads are asynchronous: POST returns an upload id, which is polled until
   * Strava reports an activity id or an error. Resolves with the activity id,
   * as a string because it may be a 64-bit integer.
   *
   * Throws StravaConflictError when Strava reports the upload as a duplicate,
   * which it determines from `external_id`.
   */
  async uploadWorkout(params: StravaUploadParams): Promise<string> {
    await this.refreshIfNeeded();

    const document = {
      version: "1.0",
      start_time: params.startTime,
      utc_offset: params.utcOffset,
      elapsed_time: params.elapsedTime,
      creator: { name: "liftosaur-sync" },
      sets: params.sets,
    };

    const form = new FormData();
    form.append(
      "file",
      new Blob([JSON.stringify(document)], { type: "application/json" }),
      `${params.externalId}.json`
    );
    form.append("data_type", "json");
    form.append("sport_type", "WeightTraining");
    form.append("external_id", params.externalId);
    form.append("name", params.name);
    if (params.description) form.append("description", params.description);

    const response = await fetch(`${this.baseUrl}/uploads`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.tokens.accessToken}` },
      body: form,
    });

    if (!response.ok) {
      throw new Error(`Strava API error ${response.status}: ${await response.text()}`);
    }

    let status = parseUploadStatus(await response.text());

    for (let attempt = 0; attempt < this.maxPollAttempts; attempt++) {
      const activityId = StravaClient.readUploadResult(status);
      if (activityId !== undefined) return activityId;

      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
      status = await this.getUploadStatus(status.id);
    }

    throw new Error(
      `Strava upload ${status.id} timed out after ${this.maxPollAttempts} polling attempts`
    );
  }

  private async getUploadStatus(uploadId: string): Promise<StravaUploadStatus> {
    const response = await fetch(`${this.baseUrl}/uploads/${uploadId}`, {
      headers: { Authorization: `Bearer ${this.tokens.accessToken}` },
    });

    if (!response.ok) {
      throw new Error(
        `Strava API error ${response.status}: ${await response.text()}`
      );
    }

    return parseUploadStatus(await response.text());
  }

  /**
   * Inspect an upload status: returns the activity id once ready, undefined
   * while still processing, and throws when the upload failed.
   */
  private static readUploadResult(status: StravaUploadStatus): string | undefined {
    if (status.error) {
      const duplicate = /duplicate of activity (\d+)/i.exec(status.error);
      if (duplicate) throw new StravaConflictError(duplicate[1]);
      throw new Error(`Strava upload failed: ${status.error}`);
    }

    return status.activityId;
  }

  getTokens(): StravaTokens {
    return this.tokens;
  }
}
