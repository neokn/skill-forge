/** Secondary adapter: EnvironmentPort on the real process. */

import type { EnvironmentPort } from "../../../core/application/ports/environment";

export class SystemEnvironment implements EnvironmentPort {
  currentWorkingDirectory(): string {
    return process.cwd();
  }

  platform(): string {
    return process.platform;
  }

  arch(): string {
    return process.arch;
  }
}

/** Stateless — a single shared instance is the port composition roots wire. */
export const systemEnvironment: EnvironmentPort = new SystemEnvironment();
