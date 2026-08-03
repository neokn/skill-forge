/** Secondary adapter: IdsPort on Web Crypto. */

import type { IdsPort } from "../../../core/application/ports/ids";

export class CryptoIds implements IdsPort {
  shortHexId(): string {
    return crypto.randomUUID().replaceAll("-", "").slice(0, 8);
  }
}

/** Stateless — a single shared instance is the port composition roots wire. */
export const cryptoIds: IdsPort = new CryptoIds();
