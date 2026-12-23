import { describe, expect, it } from "vitest";
import { blockedHostReason } from "./netAddress";

describe("blockedHostReason", () => {
  it.each([
    ["Azure's platform services", "168.63.129.16"],
    ["Azure's platform services, IPv4-mapped", "::ffff:168.63.129.16"],
    ["Azure's platform services, 6to4", "2002:a83f:8110::1"],
    ["AWS, GCP, Azure and DigitalOcean metadata", "169.254.169.254"],
    ["AWS container credentials", "169.254.170.2"],
    ["AWS metadata over IPv6", "fd00:ec2::254"],
    ["GCP metadata over IPv6", "fd20:ce::254"],
    ["Alibaba Cloud metadata", "100.100.100.200"],
    ["Oracle Cloud metadata", "192.0.0.192"],
    ["this network", "0.0.0.0"],
    ["loopback", "127.0.0.1"],
    ["documentation 1", "192.0.2.1"],
    ["documentation 2", "198.51.100.1"],
    ["documentation 3", "203.0.113.1"],
    ["6to4 relays", "192.88.99.1"],
    ["benchmarking", "198.19.255.255"],
    ["multicast", "224.0.0.1"],
    ["reserved", "240.0.0.1"],
    ["broadcast", "255.255.255.255"],
    ["unspecified over IPv6", "::"],
    ["loopback over IPv6", "::1"],
    ["IPv4-translated", "::ffff:0:10.0.0.1"],
    ["NAT64", "64:ff9b::a00:1"],
    ["NAT64 for local use", "64:ff9b:1::a00:1"],
    ["discard", "100::1"],
    ["dummy prefix", "100:0:0:1::1"],
    ["Teredo", "2001:0:4136:e378:8000:63bf:f5ff:fffe"],
    ["benchmarking over IPv6", "2001:2::1"],
    ["ORCHID", "2001:10::1"],
    ["the last protocol assignment", "2001:1ff::1"],
    ["documentation over IPv6", "2001:db8::1"],
    ["documentation over IPv6, the newer block", "3fff:fff::1"],
    ["segment routing", "5f00::1"],
    ["unique local", "fc00::1"],
    ["link-local", "fe80::1"],
    ["site-local", "fec0::1"],
    ["multicast over IPv6", "ff02::1"],
  ])("refuses %s (%s)", (_name, address) => {
    expect(blockedHostReason(address)).toBeDefined();
    if (address.includes(":")) expect(blockedHostReason(`[${address}]`)).toBeDefined();
  });

  it("allows public addresses, the neighbors of refused ranges among them", () => {
    for (const address of [
      "168.63.129.15",
      "168.63.129.17",
      "192.0.1.1",
      "192.0.3.1",
      "192.88.98.1",
      "198.51.101.1",
      "203.0.114.1",
      "223.255.255.255",
      "2001:200::1",
      "2001:4860:4860::8888",
      "2001:db9::1",
      "2002:808:808::1",
      "2606:4700:4700::1111",
      "3fff:1000::1",
      "::ffff:8.8.8.8",
    ]) {
      expect(blockedHostReason(address), address).toBeUndefined();
    }
  });
});
