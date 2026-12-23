import { movesOrigin } from "@zelto/core";
import { fail } from "./errors";

/**
 * Secrets the Studio stores (the SSO client secret) are sealed with AES-256-GCM under a key
 * derived from the deployment variable `ZELTO_ENCRYPTION_KEY`, so a database export or the
 * dashboard's data browser never shows them. Each purpose derives its own key. Sealed values
 * look like `v1.<iv>.<ciphertext>` (base64url).
 */
const KEY_VARIABLE = "ZELTO_ENCRYPTION_KEY";
const encoder = new TextEncoder();

/** Whether secrets can be sealed: the key variable is set and long enough. */
export function canSealSecrets(): boolean {
  return (process.env[KEY_VARIABLE] ?? "").length >= 32;
}

/**
 * A stored secret goes only to the origins it was saved for: fails on `field` when an update
 * keeps one (`label`) while an address it's sent to moves to another origin.
 */
export function checkKeptSecret(args: {
  /** The secret stays as stored: the update doesn't replace or remove it. */
  kept: boolean;
  from: readonly (string | undefined)[];
  to: readonly (string | undefined)[];
  field: string;
  label: string;
}): void {
  if (args.kept && movesOrigin(args.from, args.to)) {
    fail(
      "VALIDATION_FAILED",
      `${args.label} was saved for another address: enter it again to send it to the new one`,
      { field: args.field },
    );
  }
}

async function sealingKey(purpose: string): Promise<CryptoKey> {
  const secret = process.env[KEY_VARIABLE] ?? "";
  if (secret.length < 32) {
    fail(
      "VALIDATION_FAILED",
      `Set the ${KEY_VARIABLE} deployment variable (at least 32 random characters) before storing secrets`,
    );
  }
  // The `tessera:` label predates the rename to Zelto. It's part of every derived key, so
  // changing it would make every secret already sealed impossible to open.
  const material = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(`tessera:${purpose}:${secret}`),
  );
  return await crypto.subtle.importKey("raw", material, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

function toBase64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

export async function sealSecret(plaintext: string, purpose: string): Promise<string> {
  const key = await sealingKey(purpose);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(purpose) },
    key,
    encoder.encode(plaintext),
  );
  return `v1.${toBase64url(iv)}.${toBase64url(new Uint8Array(ciphertext))}`;
}

/** The plaintext of `sealed`; throws when the key changed or the value was tampered with. */
export async function openSecret(sealed: string, purpose: string): Promise<string> {
  const [version, iv, ciphertext] = sealed.split(".");
  if (version !== "v1" || !iv || !ciphertext) throw new Error("Not a sealed secret");
  const key = await sealingKey(purpose);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64url(iv), additionalData: encoder.encode(purpose) },
    key,
    fromBase64url(ciphertext),
  );
  return new TextDecoder().decode(plaintext);
}
