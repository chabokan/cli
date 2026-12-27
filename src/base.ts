import {Command, Flags} from '@oclif/core'
import axios, {AxiosRequestConfig} from 'axios'
import {BASE_API_URL, REQUEST_TIMEOUT, UPLOAD_TIMEOUT} from './constants.js'
import {
  checkUpdate,
  extractRecords,
  get_all_services,
  handleApiError,
  isEmptyObject,
  logErrorDetails,
  read_config_file,
  write_config_file,
} from './helper.js'
import {HttpsProxyAgent} from 'https-proxy-agent';
import * as ui from './ui.js'
import inquirer from 'inquirer'
import type {CloudServerRef, ConfigFile, Service, WalletRef} from './types.js'

import gotClient, {Options} from 'got'
import * as https from 'node:https'


export default abstract class BaseCommand extends Command {
  static flags = {
    help: Flags.help({char: 'h'}),
  };

  axiosConfig: AxiosRequestConfig = {
    ...axios.defaults,
    headers: {},
    timeout: REQUEST_TIMEOUT,
  };
  got = gotClient.extend();

  async read_config(): Promise<ConfigFile> {
    return read_config_file();
  }

  async write_config(object: ConfigFile): Promise<void> {
    write_config_file(object);
  }

  async get_services(filter: Record<string, string> = {}): Promise<Service[]> {
    return get_all_services(filter, this.axiosConfig);
  }

  private getProfileKey(config: ConfigFile): string | undefined {
    const profile = config.users[config.default_user];
    if (profile?.apiUrl === BASE_API_URL && profile.token?.startsWith('hub_')) {
      return profile.token;
    }
    return undefined;
  }

  async require_login(): Promise<boolean> {
    if (!this.getProfileKey(await this.read_config())) {
      this.error('Create an API key in the panel for this API address with account:read, then run chabok login.', {exit: 1});
    }
    return true;
  }

  /**
   * Resolves which service to act on. Returns `flagValue` untouched when the
   * user passed --service, otherwise fetches the account's services and
   * prompts. Returns undefined (having already logged why) when the service
   * cannot be determined, so callers should bail out on a falsy result.
   */
  async select_service(
    flagValue: string | undefined,
    filter: Record<string, string> = {},
    operation = 'Fetch Services',
  ): Promise<string | undefined> {
    if (flagValue) {
      return flagValue;
    }

    let all_services: Service[];
    try {
      all_services = await this.get_services(filter);
    } catch (error) {
      const errorInfo = handleApiError(error, 'Failed to fetch services list.', {
        endpoint: 'services/',
        operation,
      });
      this.log(ui.error(errorInfo.message));
      logErrorDetails(errorInfo, this);
      return undefined;
    }

    if (all_services.length === 0) {
      this.log(ui.info('No services available for this action.'));
      this.log(ui.hint(`See everything on your account with ${ui.cmd('chabok service list')}`));
      return undefined;
    }

    const {service} = await inquirer.prompt<{service: string}>({
      type: 'select',
      message: 'Please select a service:',
      name: 'service',
      choices: all_services,
    });
    return service;
  }

  /**
   * Resolves which cloud server (VPS) to act on, by hostname. The API needs
   * an internal `cloud_server_id` for every action, but that id is plumbing
   * only — it is never shown to, or asked of, the user. Both the flag path
   * and the interactive path fetch the list and match on hostname, so a
   * bogus `--hostname` is reported clearly instead of silently sent as-is.
   */
  async select_cloud_server(
    flagValue: string | undefined,
    operation = 'Fetch Cloudservers',
  ): Promise<CloudServerRef | undefined> {
    let records: Record<string, unknown>[];
    try {
      const {data} = await axios.get<unknown>('cloudservers/', this.axiosConfig);
      records = extractRecords(data, ['user_cloud_servers', 'cloudservers', 'results', 'data']);
    } catch (error) {
      const errorInfo = handleApiError(error, 'Failed to fetch cloud servers list.', {
        endpoint: 'cloudservers/',
        operation,
      });
      this.log(ui.error(errorInfo.message));
      logErrorDetails(errorInfo, this);
      return undefined;
    }

    if (records.length === 0) {
      this.log(ui.info('No cloud servers available for this action.'));
      this.log(ui.hint(`See everything on your account with ${ui.cmd('chabok cloudserver list')}`));
      return undefined;
    }

    const refs: CloudServerRef[] = records
      .filter((record) => record.id !== undefined && record.hostname !== undefined)
      .map((record) => ({id: String(record.id), hostname: String(record.hostname)}));

    if (flagValue) {
      const match = refs.find((ref) => ref.hostname === flagValue);
      if (!match) {
        this.log(ui.error(`Cloud server ${ui.value(flagValue)} was not found.`));
        this.log(ui.hint(`Check the available hostnames with ${ui.cmd('chabok cloudserver list')}`));
        return undefined;
      }
      return match;
    }

    const {hostname} = await inquirer.prompt<{hostname: string}>({
      type: 'select',
      message: 'Please select a cloud server:',
      name: 'hostname',
      choices: refs.map((ref) => ({value: ref.hostname, name: ref.hostname})),
    });
    return refs.find((ref) => ref.hostname === hostname);
  }

  /**
   * Prompts the user to pick a wallet, by name — mirrors `select_cloud_server`
   * in keeping the internal id out of both the flag and the prompt.
   */
  async select_wallet(flagValue: string | undefined): Promise<undefined | WalletRef> {
    let wallets: Record<string, unknown>[];
    try {
      const {data} = await axios.get<unknown>('wallets/', this.axiosConfig);
      wallets = extractRecords(data, ['wallets', 'results', 'data']);
    } catch (error) {
      const errorInfo = handleApiError(error, 'Failed to fetch wallets.', {
        endpoint: 'wallets/',
        operation: 'List Wallets',
      });
      this.log(ui.error(errorInfo.message));
      logErrorDetails(errorInfo, this);
      return undefined;
    }

    if (wallets.length === 0) {
      this.log(ui.info('You have no wallets to pay from.'));
      return undefined;
    }

    const refs: WalletRef[] = wallets
      .filter((record) => record.id !== undefined && record.name !== undefined)
      .map((record) => ({id: String(record.id), name: String(record.name)}));

    if (flagValue) {
      const match = refs.find((ref) => ref.name === flagValue);
      if (!match) {
        this.log(ui.error(`Wallet ${ui.value(flagValue)} was not found.`));
        return undefined;
      }
      return match;
    }

    const {name} = await inquirer.prompt<{name: string}>({
      type: 'select',
      message: 'Pay from which wallet?',
      name: 'name',
      choices: refs.map((ref) => ({value: ref.name, name: ref.name})),
    });
    return refs.find((ref) => ref.name === name);
  }

  async init_run(): Promise<void> {
    await checkUpdate(this.config.version)

    // Certificate verification stays on by default. CHABOK_INSECURE_TLS is an
    // explicit escape hatch for self-signed endpoints, and it warns loudly.
    const insecure = process.env.CHABOK_INSECURE_TLS === 'true';
    if (insecure) {
      this.warn('TLS certificate verification is disabled (CHABOK_INSECURE_TLS=true). Your credentials are not protected against interception.');
    }
    const main_agent = new https.Agent({
      rejectUnauthorized: !insecure
    });

    const gotConfig: Partial<Options> = {
      prefixUrl: BASE_API_URL,
      agent: {https: main_agent},
      timeout: {request: UPLOAD_TIMEOUT},
    };
    this.axiosConfig.httpsAgent = main_agent;
    this.axiosConfig.baseURL = BASE_API_URL;

    const proxy = process.env.http_proxy || process.env.https_proxy;
    if (proxy) {
      this.log(`Using proxy server ${proxy}`);
      const agent = new HttpsProxyAgent(proxy, {rejectUnauthorized: !insecure});

      this.axiosConfig.httpsAgent = agent;
      this.axiosConfig.proxy = false;
      // HttpsProxyAgent is a drop-in https.Agent at runtime, but its
      // getName() signature is not structurally compatible with @types/node.
      gotConfig.agent = {https: agent as unknown as https.Agent}
    }

    const config_json = read_config_file();

    if (isEmptyObject(config_json) || isEmptyObject(config_json.users)) {
      this.got = gotClient.extend(gotConfig);
      return;
    }

    const token = this.getProfileKey(config_json);

    if (token) {
      if (!this.axiosConfig.headers) {
        this.axiosConfig.headers = {};
      }
      this.axiosConfig.headers.Authorization = `Bearer ${token}`;
      gotConfig.headers = {Authorization: `Bearer ${token}`};
    }
    this.got = gotClient.extend(gotConfig)
  }
}
