// Type definitions for the CLI

export interface ConfigFile {
  users: Record<string, UserConfig>;
  default_user: string;
}

export interface UserConfig {
  token: string;
  apiUrl?: string;
}

/**
 * A service as offered to the user. `value`/`name` are the shape inquirer
 * expects for a choice; `platform` is kept separately so tables do not have to
 * parse it back out of the label.
 */
export interface Service {
  value: string;
  name: string;
  platform: string;
}

export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  message?: string;
  [key: string]: unknown;
}

export interface UserInfo {
  user: {
    email: string;
    [key: string]: unknown;
  };
}

export interface ServiceData {
  main_name: string;
  platform: {
    name: string;
  };
  [key: string]: unknown;
}

export interface ServicesResponse {
  services: ServiceData[];
}

export interface ChabokFile {
  service?: string;
  [key: string]: unknown;
}

export interface ErrorContext {
  endpoint?: string;
  serviceName?: string;
  operation?: string;
}

export interface ErrorInfo {
  message: string;
  status?: number;
  endpoint?: string;
  details?: string;
  code?: string;
  serviceName?: string;
  operation?: string;
}

export interface DomainResponse extends ApiResponse {
  domain_name?: string;
}

/**
 * A resolved cloud server. `id` is what the API needs in request bodies;
 * `hostname` is the only part ever shown to the user.
 */
export interface CloudServerRef {
  id: string;
  hostname: string;
}

/** A resolved wallet. `id` is what the API needs; `name` is shown to the user. */
export interface WalletRef {
  id: string;
  name: string;
}

