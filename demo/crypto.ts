import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

export const randomUUID = () => crypto.randomUUID();

export function createHash(name: string) {
  if (name !== "sha256") throw new Error(`unsupported hash: ${name}`);
  const hash = sha256.create();
  const api = {
    update(text: string) {
      hash.update(utf8ToBytes(text));
      return api;
    },
    digest: (_encoding: "hex") => bytesToHex(hash.digest()),
  };
  return api;
}
