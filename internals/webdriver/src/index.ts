import path from 'path';

import webdriver, { WebDriver, ThenableWebDriver, logging } from 'selenium-webdriver';
import * as dotenv from 'dotenv';
import { ROOT_DIR } from '@internals/common/constants';
import { exists, readFile, writeFile } from '@internals/common/fs';

/****
 * Types
 */
export interface BrowserOption {
  os?: string;
  os_version: string;
  browser?: string;
  browser_version?: string;
  device?: string;
  real_mobile?: 'true';
  browserName?: string;
  localhost?: string;
}

export type FilterBrowserOption = (option: BrowserOption) => boolean;

/****
 * Constants
 */

const env = await getEnv();

const browserOptions: Array<BrowserOption> = JSON.parse(await readFile(path.resolve(__dirname, '../browserStackOptions.json')));
// const mobileBrowserOptions: Array<BrowserOption> = JSON.parse(await readFile(path.resolve(__dirname, './browserStackMobileOptions.json'))).map((option: BrowserOption[]) => ({
//   "real_mobile": "true",
//   // "localhost": "bs-local.com",
//   ...option,
// }));

const username = env.BROWSERSTACK_USERNAME;
const accessKey = env.BROWSERSTACK_ACCESS_KEY;

const prefs = new logging.Preferences();
prefs.setLevel(logging.Type.BROWSER, logging.Level.INFO);

/****
 * Public Constants
 */
export const serverURL = `http://${username}:${accessKey}@hub-cloud.browserstack.com/wd/hub`;
export const DEFAULT_CAPABILITIES = {
  build: env.BROWSERSTACK_BUILD_NAME,
  project: env.BROWSERSTACK_PROJECT_NAME,
}

/****
 * Utility Functions
 */
async function getEnv () {
  const localEnvPath = path.resolve(ROOT_DIR, '.env')
  if (await exists(localEnvPath)) {
    return {
      ...process.env,
      ...dotenv.parse(await readFile(localEnvPath)),
    };
  }

  return process.env;
}

function shouldPrintLogs (entry: logging.Entry, capabilities: BrowserOption) {
  if (entry.message.includes('favicon')) {
    return false;
  }

  // if running in IE, it appears TFJS is already available? Ignore warnings
  // about the TFJS backend already being registered
  return entry.level.name !== 'WARNING' && capabilities?.browserName !== 'edge';
}


/****
 * Public Functions
 */
export const getBrowserstackAccessKey = () => env.BROWSERSTACK_ACCESS_KEY;

export const getBrowserOptions = (filter?: FilterBrowserOption): Array<BrowserOption> => browserOptions.filter(filter || Boolean);

// Legacy real-device entries name the platform, not the browser.
const MOBILE_BROWSER_NAMES: Record<string, string> = {
  android: 'chrome',
  iphone: 'safari',
  ipad: 'safari',
};

const toBrowserName = ({ browserName, browser }: BrowserOption) => {
  const name = browserName ?? browser;
  return (name && MOBILE_BROWSER_NAMES[name.toLowerCase()]) ?? name;
};

type DriverOptions = BrowserOption & { build?: string; project?: string };

export const toW3CCapabilities = (options: DriverOptions) => {
  const {
    os,
    os_version,
    browser_version,
    device,
    real_mobile,
    build = DEFAULT_CAPABILITIES.build,
    project = DEFAULT_CAPABILITIES.project,
  } = options;
  return {
    browserName: toBrowserName(options),
    ...(browser_version ? { browserVersion: browser_version } : {}),
    'bstack:options': {
      ...(os ? { os } : {}),
      osVersion: os_version,
      ...(device ? { deviceName: device } : {}),
      ...(real_mobile ? { realMobile: real_mobile } : {}),
      buildName: build,
      projectName: project,
      // Route the remote browser back to the CI runner through the
      // BrowserStack Local tunnel started by the setup-local action.
      local: 'true',
      localIdentifier: env.BROWSERSTACK_LOCAL_IDENTIFIER,
    },
  };
};

export const getDriver = (options: DriverOptions): ThenableWebDriver => new webdriver.Builder()
  .usingServer(serverURL)
  .setLoggingPrefs(prefs)
  .withCapabilities(toW3CCapabilities(options))
  .build();

export const printLogs = async (driver: WebDriver, capabilities: BrowserOption, verbose = false) => {
  if (capabilities?.browserName === 'firefox') {
    if (capabilities?.os === 'windows') {
      if (verbose) {
        console.log('Not printing logs, because it is Windows Firefox')
      }
      // There is a bug with Firefox not supporting the get logs method on Windows
      // https://stackoverflow.com/questions/59192232/selenium-trying-to-get-firefox-console-logs-results-in-webdrivererror-http-me
      // console.log('** Firefox on Windows does not support logging')
      return;
    }
    if (capabilities?.os === 'OS X') {
      if (verbose) {
        console.log('Not printing logs, because it is OS X Firefox')
      }
      // Firefox does not seem to support logging on OS X either
      // https://github.com/mozilla/geckodriver/issues/1698
      // console.log('** Firefox on OS X does not support logging')
      return;
    }
  }

  if (toBrowserName(capabilities) === 'safari') {
    if (verbose) {
      console.log('Not printing logs, because it is Safari')
    }
    // It looks like Safari also does not support logging
    // console.log('** Safari does not support logging')
    return;
  }

  const logs = await driver.manage().logs().get(logging.Type.BROWSER);

  if (verbose) {
    console.log(`Got ${logs.length} logs`);
  }

  for (const entry of logs) {
    if (shouldPrintLogs(entry, capabilities)) {
      console.log('LOG [%s] %s', entry.level.name, entry.message, capabilities);
    } else if (verbose) {
      console.log('Skipping log');
    }
  }
}

export const takeScreenshot = async (driver: ThenableWebDriver, target: string) => {
  const data = await driver.takeScreenshot();
  const base64Data = data.replace(/^data:image\/png;base64,/, "");
  return writeFile(target, base64Data, 'base64');
};

export async function executeAsyncScript<T, A extends Record<string, unknown>>(driver: webdriver.WebDriver, fn: (args: A) => T, args: A, {
  pollTime = 100, 
  timeout = 60 * 1000 * 5,
}: {
  pollTime?: number;
  timeout?: number;
} = {}): Promise<T> {
  const wait = (d: number) => new Promise(r => setTimeout(r, d));
  const localKey = `___result_${Math.random()}___`;
  const errorKey = `___result_${Math.random()}___`;
  const mainFn = new Function(`
    const main = ${fn.toString()}
    main(...arguments).then((result) => {
      window['${localKey}'] = result;
    }).catch(err => {
      window['${errorKey}'] = err.message;
    });
  `);
  try {
    driver.executeScript(mainFn, args);
  } catch (err) {
    if (err instanceof Error) {
      throw new Error(`Error executing main script: ${err.message}`);
    } else {
      throw err;
    }
  }
  let response: T | undefined;
  let err: string | undefined;
  const start = performance.now();
  while (!response && !err) {
    if (performance.now() - start > timeout) {
      throw new Error(`Failed to execute script after ${timeout} ms`);
    }
    try {
      response = await driver.executeScript<T | undefined>((localKey: string) => window[localKey], localKey);
    } catch(err) {
      console.error(`Error executing script (duration: ${performance.now() - start})`, err);
    }
    if (!response) {
      err = await driver.executeScript<string | undefined>((errorKey: string) => window[errorKey], errorKey);
      if (err) {
        console.log('An error was returned', err);
        throw new Error(err);
      }
    }
    await wait(pollTime);
  }
  if (!response) {
    throw new Error('Bug with code');
  }
  return response;
}

// When checking for the errorKey or localKey variables on the window object above,
// we need to declare that window can adopt any kind of variable
declare global {
  interface Window {
    [index: string]: unknown;
  }
}
