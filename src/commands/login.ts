import {Flags} from '@oclif/core'
import inquirer from 'inquirer';
import axios from "axios";
import * as ui from "../ui.js";
import {handleApiError, logErrorDetails} from "../helper.js";
import Command from "../base.js"
import {BASE_API_URL} from "../constants.js";
import type {UserInfo} from "../types.js";

export default class Login extends Command {
  static description = 'sign in with an API key from the panel';
  static flags = {
    ...Command.flags,
    token: Flags.string({char: 't', aliases: ['api-key'], description: 'Panel API key (prefer the hidden prompt or CHABOK_API_KEY)'}),
  };

  async run() {
    const {flags} = await this.parse(Login);
    const supplied = flags.token ?? process.env.CHABOK_API_KEY;
    if (!supplied && !process.stdin.isTTY) this.error('Set CHABOK_API_KEY to a panel API key.');
    const key = (supplied ?? (await inquirer.prompt<{key: string}>({
      type: 'password', name: 'key', message: 'Panel API key:',
    })).key).trim();
    if (!/^hub_[a-f0-9]{32}_[A-Za-z0-9_-]{43}$/.test(key)) {
      this.error('Use a new API key from the panel. Old login tokens are no longer supported.');
    }
    await this.init_run();
    try {
      const {data} = await axios.get<UserInfo>('accounts/info/', {
        ...this.axiosConfig, headers: {Authorization: `Bearer ${key}`},
      });
      const email = data.user?.email;
      if (!email || !email.includes('@')) throw new Error('Missing profile email');
      const config = await this.read_config();
      config.users[email] = {token: key, apiUrl: BASE_API_URL};
      config.default_user = email;
      await this.write_config(config);
      this.log(ui.success(`Signed in as ${ui.value(email)}.`));
    } catch (error) {
      const info = handleApiError(error, 'Could not save the account. Check the API key and profile email.', {endpoint: 'accounts/info/'});
      logErrorDetails(info, this);
      this.error(info.status === 403 ? 'Grant account:read to this key in the panel.' : info.message, {exit: 1});
    }
  }
}
