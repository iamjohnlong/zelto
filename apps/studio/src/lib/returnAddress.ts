/**
 * Where an app's OAuth redirect address leads, for the consent page (docs/MCP.md): a website, an
 * app on this computer (a loopback address), or whatever app opens a scheme like `cursor://`.
 */
export type ReturnAddress =
  | { kind: "website"; host: string }
  | { kind: "thisComputer" }
  | { kind: "scheme"; scheme: string };

const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;

export function returnAddress(redirectUri: string): ReturnAddress {
  const url = new URL(redirectUri);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { kind: "scheme", scheme: `${url.protocol}//` };
  }
  return LOOPBACK.test(url.hostname)
    ? { kind: "thisComputer" }
    : { kind: "website", host: url.host };
}
