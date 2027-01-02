import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request } from "node:https";
import type { IncomingMessage } from "node:http";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { MediaError } from "./media.js";

// Downloads a URL that someone else chose, from a machine that can reach
// private networks and cloud metadata. Every address is checked as it is
// connected to, so a DNS answer can't change between the check and the request.

const TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 3;

const privateV4 = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) privateV4.addSubnet(net, bits, "ipv4");

// Public IPv6 is 2000::/3, minus ranges that wrap an IPv4 address or are reserved.
const publicV6 = new BlockList();
publicV6.addSubnet("2000::", 3, "ipv6");
const reservedV6 = new BlockList();
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3ffe::", 16], ["3fff::", 20]] as const) reservedV6.addSubnet(net, bits, "ipv6");

export function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !privateV4.check(address, "ipv4");
    case 6:
      return publicV6.check(address, "ipv6") && !reservedV6.check(address, "ipv6");
    default:
      return false;
  }
}

const publicLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (error, found) => {
    if (error) return callback(error, "", 0);
    const addresses = found as LookupAddress[];
    const first = addresses[0];
    if (!first || !addresses.every((a) => isPublicAddress(a.address))) return callback(new MediaError(`${hostname} is not a public address.`), "", 0);
    if (options.all) callback(null, addresses);
    else callback(null, first.address, first.family);
  });
};

export function checkUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new MediaError("url is not a valid web address.");
  }
  if (url.protocol !== "https:") throw new MediaError("url must start with https://.");
  if (url.port !== "" || url.username || url.password) throw new MediaError("url must not contain a port, user name or password.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !isPublicAddress(host)) throw new MediaError(`${host} is not a public address.`);
  return url;
}

function open(url: URL, signal: AbortSignal, accept: string): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    request(url, { lookup: publicLookup, agent: false, signal, headers: { "User-Agent": "postline", Accept: accept } }, resolve)
      .on("error", reject)
      .end();
  });
}

export interface FetchOptions {
  accept?: string;
  redirects?: number;
  timeoutMs?: number;
}

/** Fetch a file (an image unless told otherwise) over HTTPS from a public host, giving up past `maxBytes`. */
export async function fetchPublic(value: string, maxBytes: number, options: FetchOptions = {}): Promise<Buffer> {
  const signal = AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS);
  let url = checkUrl(value);
  try {
    for (let hop = 0; hop <= (options.redirects ?? MAX_REDIRECTS); hop++) {
      const res = await open(url, signal, options.accept ?? "image/png, image/jpeg");
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.destroy();
        url = checkUrl(new URL(res.headers.location, url).toString());
        continue;
      }
      if (status !== 200) {
        res.destroy();
        throw new MediaError(`${url.hostname} answered HTTP ${status}.`);
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of res as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > maxBytes) {
          res.destroy();
          throw new MediaError(`The file at ${url.hostname} is over the ${maxBytes / 1e6} MB limit.`);
        }
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    }
  } catch (error) {
    if (error instanceof MediaError) throw error;
    throw new MediaError(signal.aborted ? `${url.hostname} took too long to answer.` : `Could not download from ${url.hostname}: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}.`);
  }
  throw new MediaError("url redirects too many times.");
}
