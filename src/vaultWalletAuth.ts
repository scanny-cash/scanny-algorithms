import { createPublicKey, randomBytes, verify } from "node:crypto";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
export const CHALLENGE_TTL_MS = 5 * 60_000;

function decodeBase58(value: string): Buffer | null {
  let number = 0n;
  for (const character of value) {
    const digit = ALPHABET.indexOf(character);
    if (digit < 0) return null;
    number = number * 58n + BigInt(digit);
  }
  const bytes: number[] = [];
  while (number > 0n) {
    bytes.unshift(Number(number & 0xffn));
    number >>= 8n;
  }
  return Buffer.from([...Array(value.match(/^1+/)?.[0].length ?? 0).fill(0), ...bytes]);
}

export function isSolanaWallet(value: string): boolean {
  return value.length >= 32 && value.length <= 44 && decodeBase58(value)?.length === 32;
}

export function createVaultChallenge(wallet: string, origin: string, now = Date.now()) {
  const nonce = randomBytes(24).toString("base64url");
  const expiresAt = new Date(now + CHALLENGE_TTL_MS).toISOString();
  const message = ["Scanny Trade Desk Sign-In", `Domain: ${new URL(origin).host}`,
    `Wallet: ${wallet}`, `Nonce: ${nonce}`, `Issued At: ${new Date(now).toISOString()}`,
    `Expiration Time: ${expiresAt}`].join("\n");
  return { nonce, message, expiresAt };
}

export function verifyVaultSignature(wallet: string, message: string, signature: unknown): boolean {
  if (!isSolanaWallet(wallet) || !Array.isArray(signature) || signature.length !== 64 ||
      signature.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)) return false;
  try {
    const key = createPublicKey({ key: Buffer.concat([ED25519_PREFIX, decodeBase58(wallet)!]),
      format: "der", type: "spki" });
    return verify(null, Buffer.from(message, "utf8"), key, Buffer.from(signature));
  } catch { return false; }
}
