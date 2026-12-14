import axios, { AxiosError, type AxiosInstance } from "axios";
import type { PterodactylListResponse } from "./types.js";

const CLIENT_API = "api/client";
const APPLICATION_API = "api/application";

export type ApiType = "client" | "application" | "admin";
export type PanelVersion = "1" | "2" | "auto";

export function configuration(env: NodeJS.ProcessEnv) {
  const legacy = env.PTERODACTYL_API_KEY;
  const client = env.PTERODACTYL_CLIENT_API_KEY || (legacy?.startsWith("ptlc_") ? legacy : undefined);
  const application = env.PTERODACTYL_APPLICATION_API_KEY || (legacy?.startsWith("ptla_") ? legacy : undefined);
  const version = env.PTERODACTYL_VERSION || "auto";
  if (version !== "1" && version !== "2" && version !== "auto") throw new Error("PTERODACTYL_VERSION must be auto, 1 or 2.");
  if (!client && !application) throw new Error("Configure a Pterodactyl client or application key.");
  if ((client && !client.startsWith("ptlc_")) || (application && !application.startsWith("ptla_"))) {
    throw new Error("Expected ptlc_ for Client and ptla_ for Application.");
  }
  const url = new URL(env.PTERODACTYL_URL || "");
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Expected an HTTP(S) panel URL without credentials, query or fragment.");
  }
  return { baseUrl: url.href, client, application, version } as const;
}

export class PterodactylClient {
  private clientApi: AxiosInstance;
  private appApi: AxiosInstance;
  private adminApi: AxiosInstance;
  version: PanelVersion = "auto";
  rootAdmin = false;

  constructor(readonly config: ReturnType<typeof configuration>) {
    const makeApi = (path: string, key?: string) => axios.create({
      baseURL: `${config.baseUrl.replace(/\/+$/, "")}/${path}`,
      headers: {
        Authorization: key ? `Bearer ${key}` : undefined,
        "Content-Type": "application/json",
        Accept: "application/vnd.pterodactyl.v1+json",
      },
      timeout: 30000,
      maxRedirects: 0,
      allowAbsoluteUrls: false,
    });
    this.clientApi = makeApi(CLIENT_API, config.client);
    this.appApi = makeApi(APPLICATION_API, config.application);
    this.adminApi = makeApi("api/admin", config.client);
  }

  async initialize() {
    this.version = this.config.version;
    if (this.version === "auto") {
      const api = this.config.client ? this.clientApi : this.appApi;
      const route = this.config.client ? "account/activity/filters" : "tags";
      try {
        const probe = await api.get(route, { timeout: 5000, validateStatus: () => true });
        if (typeof probe.data === "object" && probe.data !== null) {
          if (probe.status === 200 || probe.status === 403) this.version = "2";
          if (probe.status === 404) this.version = "1";
        }
      } catch { /* Leave inconclusive probes unclassified. */ }
      if (this.version === "auto") console.error("Panel version unknown; set PTERODACTYL_VERSION=1 or 2 for version-specific tools.");
    }
    if (this.version === "2" && this.config.client) {
      try {
        const account = await this.clientApi.get("account", { timeout: 5000 });
        this.rootAdmin = account.data?.attributes?.admin === true;
      } catch { console.error("Cannot verify root administrator status; Admin API disabled."); }
    }
  }

  api(scope: ApiType) {
    if (scope === "admin" && this.rootAdmin) return this.adminApi;
    if (scope === "client" && this.config.client) return this.clientApi;
    if (scope === "application" && this.config.application) return this.appApi;
    throw new Error(`Unavailable API: ${scope}`);
  }

  async servers<T>(scope: "client" | "application", query: Record<string, unknown>, all: boolean) {
    const api = this.api(scope);
    const result: PterodactylListResponse<T>["data"] = [];
    let page = Number(query.page ?? 1);
    for (;;) {
      const { data } = await api.get<PterodactylListResponse<T>>(scope === "client" ? "" : "servers",
        { params: { ...query, page } });
      if (!Array.isArray(data?.data) || data.data.some(item => !item?.attributes)) throw new Error("Invalid server list.");
      const pagination = data.meta?.pagination;
      result.push(...data.data);
      if (!all || !pagination) return { data: result, pagination };
      if (pagination.current_page !== page || !Number.isInteger(pagination.total_pages)) {
        throw new Error("Inconsistent server pagination; request a single page.");
      }
      if (page >= pagination.total_pages) return { data: result, pagination };
      if (!data.data.length || page >= 10000) throw new Error("Server pagination stopped before completion.");
      page++;
    }
  }

  getClientApi(): AxiosInstance {
    return this.clientApi;
  }

  getAppApi(): AxiosInstance {
    return this.appApi;
  }

  async clientGet<T>(endpoint: string, params?: Record<string, unknown>): Promise<T> {
    const response = await this.clientApi.get<T>(endpoint, { params });
    return response.data;
  }

  async clientPost<T>(endpoint: string, data?: unknown, params?: Record<string, unknown>, headers?: Record<string, string>): Promise<T> {
    const response = await this.clientApi.post<T>(endpoint, data, { params, headers });
    return response.data;
  }

  async clientPut<T>(endpoint: string, data?: unknown): Promise<T> {
    const response = await this.clientApi.put<T>(endpoint, data);
    return response.data;
  }

  async clientDelete<T>(endpoint: string): Promise<T> {
    const response = await this.clientApi.delete<T>(endpoint);
    return response.data;
  }

  async appGet<T>(endpoint: string, params?: Record<string, unknown>): Promise<T> {
    const response = await this.appApi.get<T>(endpoint, { params });
    return response.data;
  }

  async appPost<T>(endpoint: string, data?: unknown): Promise<T> {
    const response = await this.appApi.post<T>(endpoint, data);
    return response.data;
  }

  async appPatch<T>(endpoint: string, data?: unknown): Promise<T> {
    const response = await this.appApi.patch<T>(endpoint, data);
    return response.data;
  }

  async appDelete<T>(endpoint: string): Promise<T> {
    const response = await this.appApi.delete<T>(endpoint);
    return response.data;
  }
}

export function handleApiError(error: unknown): string {
  if (error instanceof AxiosError) {
    if (error.response) {
      const status = error.response.status;
      const data = error.response.data as { errors?: Array<{ code: string; status: string; detail: string }> } | undefined;
      const detail = data?.errors?.[0]?.detail;

      switch (status) {
        case 400:
          return `Error: Bad request${detail ? ` - ${detail}` : ". Check your input parameters."}`;
        case 401:
          return "Error: Unauthorized. Your API key is missing or invalid. Generate one at your panel's admin/api or account/api page.";
        case 403:
          return `Error: Forbidden${detail ? ` - ${detail}` : ". Your API key does not have permission for this action."}`;
        case 404:
          return `Error: Not found${detail ? ` - ${detail}` : ". The requested resource does not exist or the API key lacks access."}`;
        case 409:
          return `Error: Conflict${detail ? ` - ${detail}` : ". The request conflicts with the current server state."}`;
        case 412:
          return `Error: Precondition failed${detail ? ` - ${detail}` : ". The server state prevents this action."}`;
        case 422:
          return `Error: Validation failed${detail ? ` - ${detail}` : ". Check your input values."}`;
        case 429:
          return "Error: Rate limit exceeded (default: 240 req/min). Wait before making more requests.";
        case 500:
          return "Error: Internal server error on the Pterodactyl panel. Try again later.";
        default:
          return `Error: API request failed with status ${status}${detail ? ` - ${detail}` : ""}`;
      }
    } else if (error.code === "ECONNABORTED") {
      return "Error: Request timed out. Check your panel URL and network connectivity.";
    } else if (error.code === "ECONNREFUSED") {
      return "Error: Connection refused. Verify the Pterodactyl panel URL is correct and reachable.";
    }
  }
  return `Error: Unexpected error: ${error instanceof Error ? error.message : String(error)}`;
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${units[i]}`;
}

export function formatUptime(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  return parts.length > 0 ? parts.join(" ") : "<1m";
}

/**
 * Wrap arbitrary structured data for the MCP `structuredContent` field.
 * The MCP SDK requires `structuredContent` to satisfy
 * `{ [x: string]: unknown }`; raw interfaces and arrays fail that constraint
 * at compile time even though they serialise fine at runtime. This helper
 * applies the necessary `unknown`-bridge cast.
 */
export function sc<T>(value: T): { [key: string]: unknown } | undefined {
  return value === undefined ? undefined : (value as unknown as { [key: string]: unknown });
}
