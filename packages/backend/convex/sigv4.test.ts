import { describe, expect, it } from "vitest";
import { objectUrl, putObject, signingKey, signRequest } from "./lib/sigv4";

const hex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** AWS's published examples: the SigV4 test suite and the S3 header-signing examples. */
describe("SigV4", () => {
  it("derives the signing key of the IAM documentation example", async () => {
    const key = await signingKey(
      "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      "20120215",
      "us-east-1",
      "iam",
    );
    expect(hex(key)).toBe("f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d");
  });

  const suite = {
    region: "us-east-1",
    service: "service",
    credentials: {
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
    },
    date: new Date("2015-08-30T12:36:00Z"),
  };

  it("signs the test suite's get-vanilla request", async () => {
    const headers = await signRequest({
      ...suite,
      method: "GET",
      url: "https://example.amazonaws.com/",
    });
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
    );
    expect(headers["x-amz-date"]).toBe("20150830T123600Z");
  });

  it("sorts query parameters (get-vanilla-query-order-key-case)", async () => {
    const headers = await signRequest({
      ...suite,
      method: "GET",
      url: "https://example.amazonaws.com/?Param2=value2&Param1=value1",
    });
    expect(headers.authorization).toContain(
      "Signature=b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500",
    );
  });

  const s3 = {
    region: "us-east-1",
    service: "s3",
    credentials: {
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    },
    date: new Date("2013-05-24T00:00:00Z"),
  };

  it("signs the S3 GET Object example", async () => {
    const headers = await signRequest({
      ...s3,
      method: "GET",
      url: "https://examplebucket.s3.amazonaws.com/test.txt",
      headers: { Range: "bytes=0-9" },
    });
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
    expect(headers["x-amz-content-sha256"]).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });

  it("signs the S3 PUT Object example, encoding the key", async () => {
    const headers = await signRequest({
      ...s3,
      method: "PUT",
      url: "https://examplebucket.s3.amazonaws.com/test$file.text",
      headers: {
        Date: "Fri, 24 May 2013 00:00:00 GMT",
        "x-amz-storage-class": "REDUCED_REDUNDANCY",
      },
      body: "Welcome to Amazon S3.",
    });
    expect(headers["x-amz-content-sha256"]).toBe(
      "44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072",
    );
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=date;host;x-amz-content-sha256;x-amz-date;x-amz-storage-class, Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd",
    );
  });

  it("hands the signed PUT to the caller's send, and reads its answer", async () => {
    const target = {
      endpoint: "https://s3.example.com",
      region: "auto",
      bucket: "exports",
      pathStyle: true,
      credentials: s3.credentials,
    };
    const body = new TextEncoder().encode("{}\n").buffer;
    const sent: Parameters<Parameters<typeof putObject>[0]>[] = [];
    const put = (status: number, text = "") =>
      putObject(
        async (...request) => {
          sent.push(request);
          return { status, text };
        },
        target,
        "a/b.json",
        body,
        "application/json",
      );
    await put(200);
    const [url, init] = sent[0] ?? [];
    expect(url).toBe("https://s3.example.com/exports/a/b.json");
    expect(init).toMatchObject({ method: "PUT", body });
    // Everything signed is sent, but Host, which the HTTP client takes from the URL.
    const signed = /SignedHeaders=([^,]+)/.exec(init?.headers.authorization ?? "")?.[1]?.split(";");
    expect(signed).toEqual(["content-type", "host", "x-amz-content-sha256", "x-amz-date"]);
    expect(Object.keys(init?.headers ?? {}).sort()).toEqual([
      "authorization",
      "content-type",
      "x-amz-content-sha256",
      "x-amz-date",
    ]);
    await expect(
      put(403, "<Error><Code>AccessDenied</Code><Message>No</Message></Error>"),
    ).rejects.toThrow("Storage answered 403 AccessDenied: No");
    await expect(put(307)).rejects.toThrow("Storage answered 307");
  });

  it("builds path-style and virtual-hosted object URLs", () => {
    const target = {
      region: "auto",
      bucket: "exports",
      credentials: s3.credentials,
    };
    expect(
      objectUrl({ ...target, endpoint: "http://localhost:9000", pathStyle: true }, "a b/c.jsonl"),
    ).toBe("http://localhost:9000/exports/a%20b/c.jsonl");
    expect(
      objectUrl(
        { ...target, endpoint: "https://s3.eu-west-1.amazonaws.com", pathStyle: false },
        "zelto/demo/main/manifest.json",
      ),
    ).toBe("https://exports.s3.eu-west-1.amazonaws.com/zelto/demo/main/manifest.json");
    // URLs resolve dot segments: `../other` would reach (and be signed for) another bucket.
    const pathStyle = { ...target, endpoint: "http://localhost:9000", pathStyle: true };
    expect(() => objectUrl(pathStyle, "../other-bucket/x.json")).toThrow(/"\.\."/);
    expect(() => objectUrl(pathStyle, "a/./b.json")).toThrow();
    expect(objectUrl(pathStyle, "a/..b/.c")).toBe("http://localhost:9000/exports/a/..b/.c");
  });
});
