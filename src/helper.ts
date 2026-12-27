import * as fs from "node:fs";
import * as os from "node:os";
import {GLOBAL_CONF_PATH} from "./constants.js";
import axios, {AxiosRequestConfig, isAxiosError} from "axios";
import {dirname, join, relative} from "node:path";
import type {Ignore} from 'ignore';
import boxen from 'boxen';
import chalk from 'chalk';
import semver from 'semver';
import type {UserConfig, ConfigFile, Service, ServicesResponse, ServiceData, ErrorInfo, ErrorContext} from './types.js';

// The config file holds plain-text API tokens, so it must stay owner-only.
const CONFIG_FILE_MODE = 0o600;

const PACKAGE_NAME = "@chabokan.net/cli";

// The update check runs before every command, so it must never be something the
// user waits on. It is capped hard, cached, and skippable.
const UPDATE_CHECK_TIMEOUT_MS = 1500;
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const UPDATE_CACHE_PATH = join(os.tmpdir(), 'chabok-cli', 'update-check.json');

interface UpdateCache {
  checkedAt: number;
  latestVersion?: string;
}

// Node surfaces certificate problems as error codes. These are permanent
// failures: retrying will not help, and they must not be reported as a
// generic "check your internet connection".
const TLS_ERROR_CODES = new Set([
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

const HTML_ENTITIES: Record<string, string> = {
  '&nbsp;': ' ',
  '&zwnj;': '‌',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
};

/** Some API error/description text comes wrapped in HTML tags (e.g. `<p>...</p>`). */
export function stripHtml(text: string): string {
  return text
    .replaceAll(/<[^>]*>/g, '')
    .replaceAll(/&[a-z#0-9]+;/gi, (entity) => HTML_ENTITIES[entity] ?? entity)
    .trim();
}

function isTlsError(code?: string): boolean {
  return code !== undefined && TLS_ERROR_CODES.has(code);
}

export function isDebug(): boolean {
  return process.env.CHABOK_DEBUG === "true";
}

export function isObject(obj: unknown): obj is Record<string, unknown> {
  // `typeof null === 'object'`, so null needs its own check; undefined is
  // already excluded by the typeof test.
  return obj !== null && typeof obj === 'object' && obj.constructor?.name === "Object";
}

export function isEmptyObject(obj: unknown): boolean {
  return obj !== null && typeof obj === 'object' && obj.constructor === Object && Object.keys(obj).length === 0;
}

export function read_config_file(): ConfigFile {
  let config_json: ConfigFile = {
    users: {},
    default_user: ""
  };
  try {
    if (!fs.existsSync(GLOBAL_CONF_PATH)) {
      return config_json;
    }
    const fileContent = fs.readFileSync(GLOBAL_CONF_PATH).toString('utf8');
    if (!fileContent.trim()) {
      return config_json;
    }
    const parsed = JSON.parse(fileContent);
    if (isObject(parsed) && 'users' in parsed && 'default_user' in parsed) {
      config_json = {
        users: (parsed.users as Record<string, UserConfig>) || {},
        default_user: String(parsed.default_user || "")
      };
    }
  } catch (error) {
    if (isDebug()) {
      console.error(`Error reading config file (${GLOBAL_CONF_PATH}):`, error);
    }
    // File doesn't exist or invalid JSON, return default
  }

  return config_json;
}

export function write_config_file(config_json: ConfigFile): void {
  // `mode` only applies when the file is created, so tighten it explicitly
  // afterwards for configs written by older versions of the CLI.
  fs.writeFileSync(GLOBAL_CONF_PATH, JSON.stringify(config_json, null, 2), {
    mode: CONFIG_FILE_MODE,
  });
  try {
    fs.chmodSync(GLOBAL_CONF_PATH, CONFIG_FILE_MODE);
  } catch (error) {
    // chmod is unsupported on some filesystems (e.g. Windows); not fatal.
    if (isDebug()) {
      console.error(`Could not restrict permissions on ${GLOBAL_CONF_PATH}:`, error);
    }
  }
}

/**
 * Retries a request that failed before the server produced a response.
 * Only safe for idempotent (GET) calls: a response-less failure still might
 * mean a non-idempotent request was applied server-side.
 */
async function getWithRetry<T>(endpoint: string, axiosConfig: AxiosRequestConfig, retries = 2): Promise<T> {
  let lastError: unknown;
  // Attempts are inherently sequential: each one waits for the previous
  // failure and its backoff, so awaiting inside the loop is the point.
  /* eslint-disable no-await-in-loop */
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const {data} = await axios.get<T>(endpoint, axiosConfig);
      return data;
    } catch (error) {
      lastError = error;
      const isTransient = isAxiosError(error) && !error.response && !isTlsError(error.code);
      if (!isTransient || attempt === retries) {
        throw error;
      }
      if (isDebug()) {
        console.error(`Request to ${endpoint} failed (${error.code}), retrying...`);
      }
      await new Promise(resolve => {
        setTimeout(resolve, 500 * (attempt + 1));
      });
    }
  }
  /* eslint-enable no-await-in-loop */
  throw lastError;
}

/**
 * Fetches the account's services. Throws on failure so callers can surface a
 * real error instead of an empty list that reads as "you have no services".
 */
export async function get_all_services(filter: Record<string, string> = {}, axiosConfig: AxiosRequestConfig): Promise<Service[]> {
  const all_services: Service[] = [];
  const query = new URLSearchParams(filter).toString();
  const endpoint = `services/${query ? `?${query}` : ""}`;

  const data = await getWithRetry<ServicesResponse>(endpoint, axiosConfig);
  if (data.services && Array.isArray(data.services)) {
    data.services.forEach((item: ServiceData) => {
      all_services.push({
        value: item.main_name,
        name: `${item.main_name} (${item.platform.name})`,
        platform: item.platform.name
      });
    });
  }

  return all_services;
}


/**
 * Pulls a list of records out of an API response whose exact wrapper key
 * isn't guaranteed (some endpoints return a bare array, others wrap it under
 * `data`, `results`, or a resource-named key).
 */
export function extractRecords(data: unknown, wrapperKeys: string[] = []): Record<string, unknown>[] {
  if (Array.isArray(data)) {
    return data.filter((item): item is Record<string, unknown> => isObject(item));
  }
  if (isObject(data)) {
    for (const key of wrapperKeys) {
      const wrapped = data[key];
      if (Array.isArray(wrapped)) {
        return wrapped.filter((item): item is Record<string, unknown> => isObject(item));
      }
    }
  }
  return [];
}

export function trimLines(lines: string[]): string[] {
  return lines.reduce((prev, line) => {
    if (!line.trim() || line.startsWith('#')) {
      return prev
    }
    return [...prev, line]
  }, [] as string[])
}

export const loadIgnoreFile = (ignoreInstance: Ignore, ignoreFilePath: string, projectPath: string) => {
  const patterns: string[] = trimLines(
    fs.readFileSync(ignoreFilePath).toString().split('\n')
  )

  const relativeToProjectPath = patterns.map((pattern: string) => {
    const dir = dirname(ignoreFilePath)
    if (pattern.startsWith('!')) {
      const absolutePrefix = pattern.slice(1).startsWith('/') ? '/' : ''
      return '!' + absolutePrefix + relative(projectPath, join(dir, pattern.slice(1)))
    }
    const absolutePrefix = pattern.startsWith('/') ? '/' : ''
    return absolutePrefix + relative(projectPath, join(dir, pattern))
  })

  const linuxify = relativeToProjectPath.map(p => p.replaceAll('\\', '/'))

  ignoreInstance.add(linuxify)
}

export function addIgnorePatterns(ignoreInstance: Ignore, projectPath: string, dir: string) {
  const chabokignorePath = join(projectPath, dir, '.chabokignore')
  const dockerignorePath = join(projectPath, dir, '.dockerignore')
  const gitignorePath = join(projectPath, dir, '.gitignore')

  if (fs.existsSync(chabokignorePath)) {
    loadIgnoreFile(ignoreInstance, chabokignorePath, projectPath)
  } else if (fs.existsSync(dockerignorePath)) {
    loadIgnoreFile(ignoreInstance, dockerignorePath, projectPath)
  } else if (fs.existsSync(gitignorePath)) {
    loadIgnoreFile(ignoreInstance, gitignorePath, projectPath)
  }
}

/** True when the user has opted out of update checks, or we are in CI. */
function updateCheckDisabled(): boolean {
  return Boolean(
    process.env.CHABOK_NO_UPDATE_CHECK ||
    process.env.NO_UPDATE_NOTIFIER ||
    process.env.CI
  );
}

function readUpdateCache(): undefined | UpdateCache {
  try {
    const raw = fs.readFileSync(UPDATE_CACHE_PATH).toString('utf8');
    const parsed = JSON.parse(raw) as UpdateCache;
    if (typeof parsed?.checkedAt === 'number') {
      return parsed;
    }
  } catch {
    // No cache yet, or it is unreadable — treat as "never checked".
  }
  return undefined;
}

function writeUpdateCache(cache: UpdateCache): void {
  try {
    fs.mkdirSync(dirname(UPDATE_CACHE_PATH), {recursive: true});
    fs.writeFileSync(UPDATE_CACHE_PATH, JSON.stringify(cache));
  } catch (error) {
    // A cache we cannot write just means we check again next time.
    if (isDebug()) {
      console.error('Could not write the update-check cache:', error);
    }
  }
}

/**
 * Asks the npm registry for the latest published version, giving up after
 * `timeoutMs`. axios aborts on timeout rather than leaving the socket
 * dangling, so a slow network cannot hold the process open after the command
 * has finished.
 */
async function fetchLatestVersion(timeoutMs: number): Promise<string | undefined> {
  const registry = (process.env.CHABOK_NPM_REGISTRY || 'https://registry.npmjs.org').replace(/\/+$/, '');
  const url = `${registry}/${PACKAGE_NAME.replace('/', '%2f')}/latest`;
  const {data} = await axios.get<{version?: string}>(url, {
    timeout: timeoutMs,
    headers: {accept: 'application/json'},
    // This call is deliberately independent of the CLI's API client: no auth
    // header, no baseURL, no proxy-agent inherited from the command.
    transitional: {clarifyTimeoutError: true},
  });
  return data.version;
}

/**
 * Tells the user about a newer release. This runs ahead of every command, so it
 * is deliberately defensive: it is skippable, it only hits the network once a
 * day, it gives up after 1.5s, and any failure is silent. A user with no
 * internet should not notice that this function exists.
 */
export const checkUpdate = async (version: string): Promise<void> => {
  if (updateCheckDisabled()) {
    return;
  }

  try {
    const cache = readUpdateCache();
    const cacheIsFresh = cache && Date.now() - cache.checkedAt < UPDATE_CHECK_INTERVAL_MS;

    let latestVersion = cacheIsFresh ? cache.latestVersion : undefined;

    if (!cacheIsFresh) {
      try {
        latestVersion = await fetchLatestVersion(UPDATE_CHECK_TIMEOUT_MS);
      } catch (error) {
        // A failed lookup must still be recorded below, otherwise every command
        // run offline pays the timeout again.
        if (isDebug()) {
          console.error('Update check request failed:', error);
        }
      }
      writeUpdateCache({checkedAt: Date.now(), latestVersion});
    }

    if (!latestVersion || !semver.valid(latestVersion) || !semver.lt(version, latestVersion)) {
      return;
    }

    const updateType = semver.diff(version, latestVersion) ?? '';
    const lines = [
      `${updateType} update available ${chalk.dim(version)} → ${chalk.green(latestVersion)}`,
      `Run ${chalk.cyan(`npm i -g ${PACKAGE_NAME}`)} to update`,
    ];

    // stderr, not stdout: the banner must never end up inside piped output
    // such as `chabok service logs -s app > app.log`.
    process.stderr.write(boxen(lines.join('\n'), {
      margin: 1,
      padding: 1,
      align: 'center',
    }) + '\n');
  } catch (error) {
    // Never let the update check break, delay or noisily fail a real command.
    if (isDebug()) {
      console.error('Failed to check for updates:', error);
    }
  }
};

export function handleApiError(
  error: unknown,
  defaultMessage: string,
  context?: ErrorContext
): ErrorInfo {
  const errorInfo: ErrorInfo = {
    message: defaultMessage,
  };

  if (context?.endpoint) {
    errorInfo.endpoint = context.endpoint;
  }
  if (context?.serviceName) {
    errorInfo.serviceName = context.serviceName;
  }
  if (context?.operation) {
    errorInfo.operation = context.operation;
  }

  if (isAxiosError(error)) {
    // Extract endpoint from error config
    if (error.config?.url) {
      errorInfo.endpoint = error.config.url;
    }
    if (error.config?.baseURL) {
      errorInfo.endpoint = `${error.config.baseURL}${errorInfo.endpoint || ''}`;
    }

    if (error.response) {
      const {status} = error.response;
      const {data} = error.response;
      errorInfo.status = status;

      // Build detailed error message based on status code
      let message = defaultMessage;
      
      switch (status) {
        case 400:
          message = "Bad Request: Invalid parameters provided.";
          break;
        case 401:
          message = "Authentication failed: Please login again using 'chabok login'.";
          break;
        case 403:
          message = "Access denied: You don't have permission to perform this action.";
          break;
        case 404:
          if (context?.serviceName) {
            message = `Service '${context.serviceName}' not found. Please check the service name and try again.`;
          } else if (context?.operation) {
            message = `${context.operation} not found. Please verify the information and try again.`;
          } else {
            message = "Resource not found. Please verify the information and try again.";
          }
          break;
        case 409:
          message = "Conflict: The resource already exists or is in an invalid state.";
          break;
        case 422:
          message = "Validation error: The provided data is invalid.";
          break;
        case 429:
          message = "Rate limit exceeded: Too many requests. Please try again later.";
          break;
        case 500:
          message = "Server error: The server encountered an internal error. Please try again later.";
          break;
        case 502:
          message = "Bad Gateway: The server is temporarily unavailable. Please try again later.";
          break;
        case 503:
          message = "Service unavailable: The service is temporarily down. Please try again later.";
          break;
        default:
          message = defaultMessage;
      }

      // Try to extract detailed error message from response. Some endpoints
      // (e.g. cloudservers/create/) reply with a `messages` (plural) key
      // instead of `message`, and wrap the text in HTML tags.
      if (typeof data === 'object' && data !== null) {
        if ('message' in data && typeof data.message === 'string') {
          errorInfo.details = stripHtml(data.message);
          message = `${message} ${errorInfo.details}`;
        } else if ('messages' in data && typeof data.messages === 'string') {
          errorInfo.details = stripHtml(data.messages);
          message = `${message} ${errorInfo.details}`;
        } else if ('messages' in data && Array.isArray(data.messages)) {
          errorInfo.details = data.messages.map((m: unknown) => stripHtml(String(m))).join(' ');
          message = `${message} ${errorInfo.details}`;
        } else if ('error' in data && typeof data.error === 'string') {
          errorInfo.details = stripHtml(data.error);
          message = `${message} ${errorInfo.details}`;
        } else if ('detail' in data && typeof data.detail === 'string') {
          errorInfo.details = stripHtml(data.detail);
          message = `${message} ${errorInfo.details}`;
        } else if (Array.isArray(data) && data.length > 0) {
          errorInfo.details = JSON.stringify(data);
          message = `${message} ${JSON.stringify(data)}`;
        } else if (Object.keys(data).length > 0) {
          errorInfo.details = JSON.stringify(data);
        }
      } else if (typeof data === 'string') {
        errorInfo.details = stripHtml(data);
        message = `${message} ${errorInfo.details}`;
      }

      errorInfo.message = message;
      errorInfo.code = error.code || `HTTP_${status}`;
    } else if (error.request) {
      // Request was made but no response received
      if (isTlsError(error.code)) {
        errorInfo.message = `TLS error (${error.code}): the server's certificate could not be verified. If you are intentionally targeting a server with a self-signed certificate, set CHABOK_INSECURE_TLS=true.`;
        errorInfo.code = error.code;
      } else {
        switch (error.code) {
          case 'ECONNABORTED':
          case 'ETIMEDOUT': {
            errorInfo.message = "Request timeout: The server took too long to respond. Please check your connection and try again.";
            errorInfo.code = error.code;
            break;
          }
          case 'ECONNREFUSED': {
            errorInfo.message = "Connection refused: Unable to connect to the server. Please check your internet connection and try again.";
            errorInfo.code = 'ECONNREFUSED';
            break;
          }
          case 'ENOTFOUND': {
            errorInfo.message = "DNS error: Unable to resolve server address. Please check your internet connection.";
            errorInfo.code = 'ENOTFOUND';
            break;
          }
          default: {
            errorInfo.message = "Network error: Unable to reach the server. Please check your internet connection and try again.";
            errorInfo.code = error.code || 'NETWORK_ERROR';
          }
        }
      }
    } else {
      // Error in request setup
      errorInfo.message = `Request setup error: ${error.message || defaultMessage}`;
      errorInfo.code = error.code || 'REQUEST_ERROR';
    }
  } else if (error instanceof Error) {
    errorInfo.message = error.message || defaultMessage;
    errorInfo.code = (error as {code?: string}).code || 'UNKNOWN_ERROR';
    errorInfo.details = error.stack;
  } else if (typeof error === 'string') {
    errorInfo.message = error;
  }

  // Context is deliberately not prefixed onto the message: callers already
  // mention the service they are acting on, and the status-specific messages
  // above name it too. It is kept on `errorInfo` for the debug output.
  return errorInfo;
}

export function logErrorDetails(errorInfo: ErrorInfo, command: {log: (msg: string) => void}): void {
  if (errorInfo.status === 401 || errorInfo.status === 403) process.exitCode = 1;
  if (!isDebug()) {
    return;
  }
  command.log(chalk.dim('--- Error Details ---'));
  if (errorInfo.operation) {
    command.log(chalk.dim(`Operation: ${errorInfo.operation}`));
  }
  if (errorInfo.serviceName) {
    command.log(chalk.dim(`Service: ${errorInfo.serviceName}`));
  }
  if (errorInfo.status) {
    command.log(chalk.dim(`Status Code: ${errorInfo.status}`));
  }
  if (errorInfo.endpoint) {
    command.log(chalk.dim(`Endpoint: ${errorInfo.endpoint}`));
  }
  if (errorInfo.code) {
    command.log(chalk.dim(`Error Code: ${errorInfo.code}`));
  }
  if (errorInfo.details) {
    command.log(chalk.dim(`Details: ${errorInfo.details}`));
  }
  command.log(chalk.dim('--- End Error Details ---'));
}
