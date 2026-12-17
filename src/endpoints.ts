import { getQoderChatURL, getQoderModelListURL, getQoderRegionHeaders, isQoderCNMode } from "./cosy.js";
import { isQoderDebugEnabled, logDebug } from "./debug-log.js";

export interface QoderGatewayEndpoint {
  origin: string;
}

/**
 * Global gateway candidate pool, mirroring qodercli's endpoint election.
 * qodercli probes these origins' /algo/api/v1/ping, elects the fastest healthy
 * one and re-elects every 5 minutes. The hosts flap independently — pinning
 * the plugin to a single origin (api.qoder.sh) surfaces TLS resets and dead
 * streams while qodercli stays healthy on another member of the pool.
 */
export const QODER_GLOBAL_GATEWAY_ENDPOINTS: readonly QoderGatewayEndpoint[] = [
  { origin: "https://api.qoder.sh" },
  { origin: "https://api3.qoder.sh" },
];

const ELECTION_TTL_MS = 5 * 60 * 1000;
const PROBE_TIMEOUT_MS = 3_000;
const FAILURE_COOLDOWN_MS = 5 * 60 * 1000;

const TRANSPORT_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
]);

interface ElectionState {
  at: number;
  endpoints: QoderGatewayEndpoint[];
}

let election: ElectionState | null = null;
let electionInflight: Promise<ElectionState> | null = null;
const failedAt = new Map<string, number>();

function logEndpoints(event: string, details: Record<string, unknown>): void {
  if (isQoderDebugEnabled()) logDebug("endpoints", { event, ...details });
}

/**
 * True for connection-level failures worth failing over to another endpoint
 * for: undici's bare TypeError("fetch failed"/"terminated"), a connect timeout
 * from withQoderHttpTimeout, or a raw errno code on the error or its cause.
 * Business/HTTP errors are not transport errors and must not trigger failover.
 */
export function isQoderTransportError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.message === "fetch failed" || error.message === "terminated") return true;
  if (error.message.startsWith("Qoder ") && error.message.includes(" timeout after ")) return true;
  if (/socket hang up|other side closed/i.test(error.message)) return true;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && TRANSPORT_ERROR_CODES.has(code)) return true;
  const cause = (error as { cause?: { code?: unknown } }).cause;
  if (cause && typeof cause.code === "string" && TRANSPORT_ERROR_CODES.has(cause.code)) return true;
  return false;
}

async function probeQoderEndpoint(endpoint: QoderGatewayEndpoint): Promise<number | null> {
  const startedAt = Date.now();
  try {
    const response = await fetch(`${endpoint.origin}/algo/api/v1/ping`, {
      method: "GET",
      headers: { Accept: "*/*", ...getQoderRegionHeaders(endpoint.origin) },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => {});
    return response.ok ? Date.now() - startedAt : null;
  } catch {
    return null;
  }
}

async function runElection(): Promise<ElectionState> {
  const probes = await Promise.all(
    QODER_GLOBAL_GATEWAY_ENDPOINTS.map(async (endpoint, index) => ({
      endpoint,
      index,
      latencyMs: await probeQoderEndpoint(endpoint),
    })),
  );
  const healthy = probes
    .filter((probe): probe is typeof probe & { latencyMs: number } => probe.latencyMs !== null)
    .sort((a, b) => a.latencyMs - b.latencyMs || a.index - b.index)
    .map((probe) => probe.endpoint);
  logEndpoints("elect", { healthy: healthy.map((endpoint) => endpoint.origin) });
  return { at: Date.now(), endpoints: healthy };
}

function isFailedRecently(origin: string): boolean {
  const at = failedAt.get(origin);
  return at !== undefined && Date.now() - at < FAILURE_COOLDOWN_MS;
}

/** Elected healthy endpoints first (fastest first), then remaining candidates; recently failed origins go last. */
export async function getQoderGatewayEndpoints(mode?: string): Promise<QoderGatewayEndpoint[]> {
  if (isQoderCNMode(mode)) return [];
  if (!election || Date.now() - election.at > ELECTION_TTL_MS) {
    if (!electionInflight) {
      electionInflight = runElection()
        .then((state) => {
          election = state;
          return state;
        })
        .finally(() => {
          electionInflight = null;
        });
    }
    try {
      await electionInflight;
    } catch {}
  }
  const healthy = (election?.endpoints ?? []).filter((endpoint) => !isFailedRecently(endpoint.origin));
  const healthyOrigins = new Set(healthy.map((endpoint) => endpoint.origin));
  const rest = QODER_GLOBAL_GATEWAY_ENDPOINTS.filter((endpoint) => !healthyOrigins.has(endpoint.origin)).sort(
    (a, b) => Number(isFailedRecently(a.origin)) - Number(isFailedRecently(b.origin)),
  );
  return [...healthy, ...rest];
}

function gatewayURL(endpoint: QoderGatewayEndpoint, template: string): string {
  const url = new URL(template);
  return `${endpoint.origin}${url.pathname}${url.search}`;
}

/**
 * Chat endpoint URLs in failover order. Global mode elects among the pool;
 * CN mode keeps its single gateway (or VPC override).
 */
export async function getQoderGatewayChatURLs(mode?: string): Promise<string[]> {
  if (isQoderCNMode(mode)) return [getQoderChatURL(mode)];
  const template = getQoderChatURL("global");
  const endpoints = await getQoderGatewayEndpoints(mode);
  return endpoints.map((endpoint) => gatewayURL(endpoint, template));
}

/** Model-list endpoint URLs in failover order (same election as chat). */
export async function getQoderGatewayModelListURLs(mode?: string): Promise<string[]> {
  if (isQoderCNMode(mode)) return [getQoderModelListURL(mode)];
  const template = getQoderModelListURL("global");
  const endpoints = await getQoderGatewayEndpoints(mode);
  return endpoints.map((endpoint) => gatewayURL(endpoint, template));
}

/** Put an origin into cooldown after a transport failure and force a fresh election. */
export function reportQoderEndpointFailure(requestURL: string): void {
  try {
    const origin = new URL(requestURL).origin;
    failedAt.set(origin, Date.now());
    election = null;
    logEndpoints("failure", { origin });
  } catch {}
}

/** Test helper: clear cached election state and failure cooldowns. */
export function resetQoderEndpointElection(): void {
  election = null;
  electionInflight = null;
  failedAt.clear();
}
