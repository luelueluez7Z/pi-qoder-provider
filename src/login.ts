import crypto from "node:crypto";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai";
import { getMachineId, getQoderMode, getQoderOpenApiUrl, getQoderRegionHeaders, getQoderUserInfoURL, isQoderCNMode } from "./cosy.js";
import { withQoderHttpTimeout } from "./http.js";
import { credentialsFromPat } from "./pat.js";

// The pi login dialog wires onPrompt/onAuth/onProgress to a focused input. We
// must use those callbacks directly rather than opening our own UI surface
// (which would steal focus and leave onPrompt unable to receive keystrokes).
type PromptFn = (p: { message: string; placeholder?: string; allowEmpty?: boolean }) => Promise<string>;

function getPrompt(callbacks: OAuthLoginCallbacks): PromptFn {
  return (callbacks as unknown as { onPrompt: PromptFn }).onPrompt;
}

function getProgress(callbacks: OAuthLoginCallbacks): ((msg: string) => void) | undefined {
  return (callbacks as unknown as { onProgress?: (msg: string) => void }).onProgress;
}

function getSignal(callbacks: OAuthLoginCallbacks): AbortSignal | undefined {
  return (callbacks as unknown as { signal?: AbortSignal }).signal;
}

export function generatePKCE() {
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
  return { codeVerifier, codeChallenge };
}

function parseExpiresAt(s?: string, expiresInSeconds?: number): number {
  if (s) {
    const t = Date.parse(s);
    if (!Number.isNaN(t)) return t;
    const ms = Number.parseInt(s, 10);
    if (!Number.isNaN(ms) && ms > 0) return ms;
  }
  if (expiresInSeconds && expiresInSeconds > 0) return Date.now() + expiresInSeconds * 1000;
  return Date.now() + 30 * 24 * 60 * 60 * 1000; // default 30 days
}

export async function interactiveLogin(
  callbacks: OAuthLoginCallbacks,
  mode: string = getQoderMode(),
): Promise<OAuthCredentials> {
  const prompt = getPrompt(callbacks);
  const pat = await prompt({
    message: isQoderCNMode(mode)
      ? "Paste a Qoder CN Personal Access Token, or leave empty to cancel"
      : "Paste a Qoder Personal Access Token (pt-...), or leave empty for browser login",
    placeholder: "pt-...",
    allowEmpty: true,
  });
  if (getSignal(callbacks)?.aborted) throw new Error("Login cancelled");
  if (pat?.trim()) {
    return patLogin(callbacks, pat.trim(), mode);
  }

  if (isQoderCNMode(mode)) {
    throw new Error(
      "Qoder CN browser login is not supported here. Paste a Qoder CN PAT from https://qoder.com.cn/account/integrations or set QODERCN_PERSONAL_ACCESS_TOKEN.",
    );
  }
  if (getSignal(callbacks)?.aborted) throw new Error("Login cancelled");
  return runDeviceFlow(callbacks);
}

/** Prompt for a PAT (if not provided) and exchange it for full credentials. */
async function patLogin(
  callbacks: OAuthLoginCallbacks,
  providedPat?: string,
  mode: string = getQoderMode(),
): Promise<OAuthCredentials> {
  let pat = providedPat;
  if (!pat) {
    const prompt = getPrompt(callbacks);
    const entered = await prompt({
      message: isQoderCNMode(mode)
        ? "Paste your Qoder CN Personal Access Token"
        : "Paste your Qoder Personal Access Token (pt-...)",
      placeholder: "pt-...",
      allowEmpty: false,
    });
    if (getSignal(callbacks)?.aborted) throw new Error("Login cancelled");
    pat = entered?.trim();
  }
  if (!pat) throw new Error("No Personal Access Token provided");

  getProgress(callbacks)?.("Exchanging access token...");
  const creds = await credentialsFromPat(pat, mode);
  getProgress(callbacks)?.("Login successful!");
  return creds;
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason || new Error("Login cancelled"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason || new Error("Login cancelled"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function runDeviceFlow(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
  const { codeVerifier, codeChallenge } = generatePKCE();
  const nonce = crypto.randomUUID();
  const machineID = getMachineId();

  const verificationURI = `https://qoder.com/device/selectAccounts?challenge=${codeChallenge}&challenge_method=S256&machine_id=${machineID}&nonce=${nonce}`;
  getProgress(callbacks)?.("Please complete login in your browser...");

  (callbacks as unknown as { onAuth: (info: { url: string; instructions: string }) => void }).onAuth({
    url: verificationURI,
    instructions: "Click to sign in with your Qoder account in the browser.",
  });

  const pollURL = `${getQoderOpenApiUrl("global")}/api/v1/deviceToken/poll?nonce=${encodeURIComponent(nonce)}&verifier=${encodeURIComponent(codeVerifier)}&challenge_method=S256`;
  const pollInterval = 2000;
  const maxAttempts = 90; // ~3 minutes

  // Track consecutive network failures separately from total attempts. Network
  // blips (DNS/IP fallback, transient timeouts) should not abort the whole login
  // when the user has already authorized in the browser — keep polling.
  let consecutiveNetworkErrors = 0;
  const maxConsecutiveNetworkErrors = 5;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (getSignal(callbacks)?.aborted) throw new Error("Login cancelled");
    await abortableDelay(pollInterval, getSignal(callbacks));

    try {
      const response = await withQoderHttpTimeout("device token poll", getSignal(callbacks), (signal) =>
        fetch(pollURL, {
          method: "GET",
          headers: {
            Accept: "application/json",
            "User-Agent": "pi-provider-qoder",
            ...getQoderRegionHeaders(pollURL),
          },
          signal,
        }),
      );
      consecutiveNetworkErrors = 0; // a successful HTTP response clears the counter

      if (response.status === 202 || response.status === 404) continue; // pending

      if (!response.ok) {
        const errText = await withQoderHttpTimeout("device token error body", getSignal(callbacks), () =>
          response.text(),
        );
        throw new Error(`Device token poll failed: ${response.status} ${response.statusText}. Response: ${errText}`);
      }

      const tokenData = await withQoderHttpTimeout(
        "device token response body",
        getSignal(callbacks),
        () =>
          response.json() as Promise<{
            token: string;
            user_id: string;
            refresh_token: string;
            expires_at?: string;
            expires_in?: number;
          }>,
      );
      if (!tokenData.token) throw new Error("Device token poll returned empty access token");
      const expireMs = parseExpiresAt(tokenData.expires_at, tokenData.expires_in);

      // Fetch user info (best effort)
      getProgress(callbacks)?.("Fetching user profile...");
      let email = "";
      let name = "";
      try {
        const userInfoURL = getQoderUserInfoURL("global");
        const userinfo = await withQoderHttpTimeout("device userinfo", getSignal(callbacks), async (signal) => {
          const userinfoRes = await fetch(userInfoURL, {
            method: "GET",
            headers: {
              Authorization: `Bearer ${tokenData.token}`,
              Accept: "application/json",
              "User-Agent": "pi-provider-qoder",
              ...getQoderRegionHeaders(userInfoURL),
            },
            signal,
          });
          if (!userinfoRes.ok) return null;
          return (await userinfoRes.json()) as { email?: string; name?: string; username?: string };
        });
        if (userinfo) {
          email = userinfo.email || "";
          name = userinfo.name || userinfo.username || "";
        }
      } catch {}

      getProgress(callbacks)?.("Login successful!");
      return {
        refresh: `${tokenData.refresh_token}|${tokenData.user_id}|${machineID}`,
        access: tokenData.token,
        expires: expireMs - 5 * 60 * 1000, // 5 min buffer
        userID: tokenData.user_id,
        email,
        name,
        machineID,
      } as OAuthCredentials;
    } catch (e: unknown) {
      const err = e as { name?: string };
      if (err.name === "AbortError" || getSignal(callbacks)?.aborted) throw new Error("Login cancelled");
      // Network-level failure (TypeError "fetch failed" / timeout). The user may
      // have already authorized in the browser, so don't abort — retry polling.
      consecutiveNetworkErrors++;
      if (consecutiveNetworkErrors <= maxConsecutiveNetworkErrors) {
        getProgress(callbacks)?.("Network hiccup, retrying...");
        continue;
      }
      throw e;
    }
  }

  throw new Error("Authorization timed out");
}
