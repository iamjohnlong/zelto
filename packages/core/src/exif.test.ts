import { describe, expect, it } from "vitest";
import { imageSize } from "./assets";
import { photoFile, readExif, removeGps } from "./exif";

const fileOf = (bytes: Uint8Array) =>
  photoFile(bytes.length, async (start, end) => bytes.slice(start, end));

const readBytes = (bytes: Uint8Array) => readExif(fileOf(bytes));

/** The file with its location removed, or null when it has none; the input isn't changed. */
async function stripped(bytes: Uint8Array): Promise<Uint8Array | null> {
  const edits = await removeGps(fileOf(bytes));
  if (!edits) throw new Error("couldn't be checked");
  if (edits.length === 0) return null;
  const out = bytes.slice();
  for (const edit of edits) out.set(edit.bytes, edit.at);
  return out;
}

const latin1 = (bytes: Uint8Array) => new TextDecoder("latin1").decode(bytes);
const utf8 = (text: string) => new TextEncoder().encode(text);

function joined(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const u32be = (value: number) => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
};

type Value =
  | { type: "ascii"; text: string }
  | { type: "short"; values: number[] }
  | { type: "long"; values: number[] }
  | { type: "byte"; values: number[] }
  | { type: "rational"; values: [number, number][] };

const TYPE_IDS = { byte: 1, ascii: 2, short: 3, long: 4, rational: 5 } as const;

/**
 * A little- or big-endian TIFF block with IFD0, an Exif IFD and a GPS IFD. Pointers to the
 * sub-directories are filled in by the builder.
 */
function tiffBlock(
  dirs: { image: [number, Value][]; photo: [number, Value][]; gps: [number, Value][] },
  little = true,
): Uint8Array {
  const buffer = new Uint8Array(4096);
  const view = new DataView(buffer.buffer);
  const u16 = (at: number, value: number) => view.setUint16(at, value, little);
  const u32 = (at: number, value: number) => view.setUint32(at, value, little);
  buffer.set(little ? [0x49, 0x49] : [0x4d, 0x4d], 0);
  u16(2, 42);
  u32(4, 8);
  let data = 2048;
  const writeIfd = (at: number, entries: [number, Value][]) => {
    u16(at, entries.length);
    entries.forEach(([tag, value], index) => {
      const entry = at + 2 + index * 12;
      u16(entry, tag);
      u16(entry + 2, TYPE_IDS[value.type]);
      let bytes: number[];
      if (value.type === "ascii") bytes = [...new TextEncoder().encode(`${value.text}\0`)];
      else if (value.type === "byte") bytes = value.values;
      else {
        const scratch = new DataView(new ArrayBuffer(64));
        let size = 0;
        for (const item of value.values) {
          if (value.type === "short") {
            scratch.setUint16(size, item as number, little);
            size += 2;
          } else if (value.type === "long") {
            scratch.setUint32(size, item as number, little);
            size += 4;
          } else {
            const [numerator, denominator] = item as [number, number];
            scratch.setUint32(size, numerator, little);
            scratch.setUint32(size + 4, denominator, little);
            size += 8;
          }
        }
        bytes = [...new Uint8Array(scratch.buffer, 0, size)];
      }
      const count =
        value.type === "ascii" || value.type === "byte"
          ? bytes.length
          : value.type === "short"
            ? value.values.length
            : value.values.length;
      u32(entry + 4, count);
      if (bytes.length <= 4) buffer.set(bytes, entry + 8);
      else {
        u32(entry + 8, data);
        buffer.set(bytes, data);
        data += bytes.length + (bytes.length % 2);
      }
    });
    u32(at + 2 + entries.length * 12, 0);
    return at + 2 + entries.length * 12 + 4;
  };
  const photoAt = 512;
  const gpsAt = 1024;
  writeIfd(8, [
    ...dirs.image,
    [0x8769, { type: "long", values: [photoAt] }],
    ...(dirs.gps.length
      ? ([[0x8825, { type: "long", values: [gpsAt] }]] as [number, Value][])
      : []),
  ]);
  writeIfd(photoAt, dirs.photo);
  if (dirs.gps.length) writeIfd(gpsAt, dirs.gps);
  return buffer.slice(0, data);
}

const camera = {
  image: [
    [0x010f, { type: "ascii", text: "FUJIFILM" }],
    [0x0110, { type: "ascii", text: "X-T5" }],
    [0x0112, { type: "short", values: [1] }],
  ] as [number, Value][],
  photo: [
    [0x829a, { type: "rational", values: [[1, 250]] }],
    [0x829d, { type: "rational", values: [[28, 10]] }],
    [0x8827, { type: "short", values: [400] }],
    [0x9003, { type: "ascii", text: "2026:05:01 13:45:10" }],
    [0x9011, { type: "ascii", text: "+02:00" }],
    [0x920a, { type: "rational", values: [[35, 1]] }],
    [0xa434, { type: "ascii", text: "XF35mmF1.4 R" }],
  ] as [number, Value][],
  gps: [
    [0x0001, { type: "ascii", text: "N" }],
    [
      0x0002,
      {
        type: "rational",
        values: [
          [52, 1],
          [31, 1],
          [1234, 100],
        ],
      },
    ],
    [0x0003, { type: "ascii", text: "E" }],
    [
      0x0004,
      {
        type: "rational",
        values: [
          [13, 1],
          [24, 1],
          [3600, 100],
        ],
      },
    ],
    [0x0005, { type: "byte", values: [0] }],
    [0x0006, { type: "rational", values: [[345, 10]] }],
  ] as [number, Value][],
};

const XMP = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description exif:GPSLatitude="52,31.2N" exif:GPSLongitude="13,24.6E"><exif:GPSAltitude>345/10</exif:GPSAltitude></rdf:Description></rdf:RDF></x:xmpmeta>`;

/** A JPEG: SOI, APP1 Exif, optional APP1 XMP, a 640×480 frame header, then "image data". */
function jpeg(tiff: Uint8Array, xmp?: string): Uint8Array {
  const segment = (marker: number, body: Uint8Array) => {
    const out = new Uint8Array(4 + body.length);
    out.set([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff]);
    out.set(body, 4);
    return out;
  };
  const exif = new Uint8Array([...new TextEncoder().encode("Exif\0\0"), ...tiff]);
  const parts = [
    new Uint8Array([0xff, 0xd8]),
    segment(0xe1, exif),
    ...(xmp
      ? [segment(0xe1, new TextEncoder().encode(`http://ns.adobe.com/xap/1.0/\0${xmp}`))]
      : []),
    segment(
      0xc0,
      new Uint8Array([8, 0x01, 0xe0, 0x02, 0x80, 3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1]),
    ),
    segment(0xda, new Uint8Array([1, 1, 0, 0, 0x3f, 0])),
    new Uint8Array([0x12, 0x34, 0x56, 0xff, 0xd9]),
  ];
  return joined(parts);
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const pngChunk = (type: string, data: Uint8Array) => {
  const typed = joined([utf8(type), data]);
  return joined([u32be(data.length), typed, u32be(crc32(typed))]);
};

const PNG_START = joined([
  new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  pngChunk("IHDR", joined([u32be(10), u32be(20), new Uint8Array(5)])),
]);
const png = (...chunks: Uint8Array[]) =>
  joined([PNG_START, ...chunks, pngChunk("IEND", new Uint8Array())]);
const pngXmp = (text: Uint8Array, compressed = false) =>
  pngChunk(
    "iTXt",
    joined([utf8(`XML:com.adobe.xmp\0${compressed ? "\x01" : "\0"}\0en\0XMP\0`), text]),
  );
/** The image data in many chunks, 3 MB together: more than is fetched at once. */
const IMAGE_DATA = Array.from({ length: 48 }, (_, i) =>
  pngChunk("IDAT", new Uint8Array(64 * 1024).fill(i + 1)),
);

/** A PNG's chunks, each with whether its CRC is right. */
function chunksOf(file: Uint8Array) {
  const view = new DataView(file.buffer, file.byteOffset);
  const chunks: { type: string; crcOk: boolean }[] = [];
  for (let at = 8; at < file.length; ) {
    const end = at + 8 + view.getUint32(at);
    chunks.push({
      type: latin1(file.subarray(at + 4, at + 8)),
      crcOk: view.getUint32(end) === crc32(file.subarray(at + 4, end)),
    });
    at = end + 4;
  }
  return chunks;
}

/** A WebP: image data first, metadata chunks after it, as the format orders them. */
function webp(chunks: [string, Uint8Array][]): Uint8Array {
  const body = joined([
    utf8("WEBP"),
    ...chunks.flatMap(([type, data]) => {
      const size = new Uint8Array(4);
      new DataView(size.buffer).setUint32(0, data.length, true);
      return [utf8(type), size, data, new Uint8Array(data.length % 2)];
    }),
  ]);
  const size = new Uint8Array(4);
  new DataView(size.buffer).setUint32(0, body.length, true);
  return joined([utf8("RIFF"), size, body]);
}

/** A HEIC with an Exif item and an XMP item, stored after the `meta` box or in its `idat`. */
function heic(tiff: Uint8Array, xmp: Uint8Array, method: 0 | 1 | 2 = 0): Uint8Array {
  const box = (type: string, ...parts: Uint8Array[]) => {
    const body = joined(parts);
    return joined([u32be(body.length + 8), utf8(type), body]);
  };
  const u16 = (value: number) => new Uint8Array([value >> 8, value & 0xff]);
  const infe = (id: number, type: string, rest: string) =>
    box("infe", new Uint8Array([2, 0, 0, 0]), u16(id), u16(0), utf8(`${type}\0${rest}`));
  const iinf = box(
    "iinf",
    new Uint8Array(4),
    u16(2),
    infe(1, "Exif", ""),
    infe(2, "mime", "application/rdf+xml\0"),
  );
  const exif = joined([new Uint8Array(4), tiff]);
  const build = (at: number) => {
    const item = (id: number, start: number, length: number) =>
      joined([u16(id), u16(method), u16(0), u16(1), u32be(start), u32be(length)]);
    const iloc = box(
      "iloc",
      new Uint8Array([1, 0, 0, 0]),
      u16(0x4400),
      u16(2),
      item(1, at, exif.length),
      item(2, at + exif.length, xmp.length),
    );
    return joined([
      box("ftyp", utf8("heic"), new Uint8Array(4)),
      box("meta", new Uint8Array(4), iinf, iloc, ...(method === 1 ? [box("idat", exif, xmp)] : [])),
    ]);
  };
  if (method === 1) return build(0);
  return joined([build(build(0).length + 8), box("mdat", exif, xmp)]);
}

/** Bytes that differ, as [first, last] offsets. */
function changedRange(before: Uint8Array, after: Uint8Array): [number, number] {
  let first = 0;
  while (before[first] === after[first]) first++;
  let last = before.length - 1;
  while (before[last] === after[last]) last--;
  return [first, last];
}

describe("readExif", () => {
  it("reads camera, lens, exposure, time and location from a JPEG", async () => {
    expect(await readBytes(jpeg(tiffBlock(camera)))).toEqual({
      make: "FUJIFILM",
      model: "X-T5",
      lens: "XF35mmF1.4 R",
      takenAt: "2026-05-01T13:45:10+02:00",
      exposureTime: 0.004,
      fNumber: 2.8,
      iso: 400,
      focalLength: 35,
      orientation: 1,
      gps: { lat: 52.5200944, lng: 13.41, altitude: 34.5 },
    });
  });

  it("reads big-endian blocks, southern and western coordinates, and a PNG eXIf chunk", async () => {
    const south = {
      ...camera,
      gps: camera.gps.map(([tag, value]): [number, Value] =>
        tag === 0x0001
          ? [tag, { type: "ascii", text: "S" }]
          : tag === 0x0003
            ? [tag, { type: "ascii", text: "W" }]
            : [tag, value],
      ),
    };
    const exif = await readBytes(png(pngChunk("eXIf", tiffBlock(south, false))));
    expect(exif?.gps).toEqual({ lat: -52.5200944, lng: -13.41, altitude: 34.5 });
    expect(exif?.make).toBe("FUJIFILM");
  });

  it("returns null for files without EXIF and survives a truncated block", async () => {
    expect(await readBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]))).toBeNull();
    const file = jpeg(tiffBlock(camera));
    expect(await readBytes(file.subarray(0, 40))).toBeNull();
  });

  it("leaves out the location when there is none and a local time without offset", async () => {
    const exif = await readBytes(
      jpeg(
        tiffBlock({
          image: camera.image,
          photo: [[0x9003, { type: "ascii", text: "2025:12:24 18:00:00" }]],
          gps: [],
        }),
      ),
    );
    expect(exif?.gps).toBeUndefined();
    expect(exif?.takenAt).toBe("2025-12-24T18:00:00");
  });
});

describe("removeGps", () => {
  it("removes the GPS directory and XMP location of a JPEG, keeping its length and the rest", async () => {
    const file = jpeg(tiffBlock(camera), XMP);
    const result = await stripped(file);
    if (!result) throw new Error("expected removal");
    const after = await readBytes(result);
    expect(after?.gps).toBeUndefined();
    expect(after?.gpsRemoved).toBe(true);
    expect(after?.make).toBe("FUJIFILM");
    expect(after?.takenAt).toBe("2026-05-01T13:45:10+02:00");
    const text = latin1(result);
    expect(text).not.toContain("52,31.2N");
    expect(text).not.toContain("345/10");
    expect(text).toContain('exif:GPSLatitude="');
    // The image itself (frame header and data) is untouched, so it still decodes the same.
    expect(imageSize(result)).toEqual({ width: 640, height: 480 });
    expect([...result.subarray(-5)]).toEqual([0x12, 0x34, 0x56, 0xff, 0xd9]);
    expect(await stripped(result)).toBeNull();
  });

  it("finds a PNG's EXIF before and after its image data, and rewrites the chunk's CRC", async () => {
    const exif = pngChunk("eXIf", tiffBlock(camera));
    for (const file of [png(exif, ...IMAGE_DATA), png(...IMAGE_DATA, exif)]) {
      expect((await readBytes(file))?.gps).toBeDefined();
      const result = await stripped(file);
      if (!result) throw new Error("expected removal");
      expect((await readBytes(result))?.gps).toBeUndefined();
      expect((await readBytes(result))?.make).toBe("FUJIFILM");
      expect(chunksOf(result).every((chunk) => chunk.crcOk)).toBe(true);
      // Nothing outside the EXIF chunk changed.
      const at = latin1(file).indexOf("eXIf");
      const [first, last] = changedRange(file, result);
      expect(first).toBeGreaterThan(at);
      expect(last).toBeLessThan(at + exif.length);
    }
  });

  it("blanks the XMP location of a PNG, and a compressed XMP text whole", async () => {
    const plain = await stripped(png(...IMAGE_DATA, pngXmp(utf8(XMP))));
    if (!plain) throw new Error("expected removal");
    expect(latin1(plain)).not.toContain("52,31.2N");
    expect(latin1(plain)).toContain('exif:GPSLatitude="');
    expect(chunksOf(plain).every((chunk) => chunk.crcOk)).toBe(true);

    const packed = new Uint8Array([0x78, 0x9c, 1, 2, 3, 4, 5]);
    const result = await stripped(png(pngXmp(packed, true)));
    if (!result) throw new Error("expected removal");
    expect(latin1(result)).toContain("XML:com.adobe.xmp\0\0\0en\0XMP\0       ");
    expect(chunksOf(result).every((chunk) => chunk.crcOk)).toBe(true);
    expect(await stripped(result)).toBeNull();
  });

  it("blanks the EXIF a PNG holds as a raw profile text, plain or compressed", async () => {
    const hex = "\nexif\n      12\n45786966000049492a00\n";
    const comment = pngChunk("tEXt", utf8("Comment\0a harbour"));
    for (const [type, text] of [
      ["tEXt", `Raw profile type exif\0${hex}`],
      ["zTXt", "Raw profile type APP1\0\0x\x9cpacked"],
    ] as const) {
      const file = png(comment, pngChunk(type, utf8(text)), ...IMAGE_DATA);
      const result = await stripped(file);
      if (!result) throw new Error("expected removal");
      const keyword = text.slice(0, text.indexOf("\0") + 1);
      const blank = " ".repeat(utf8(text).length - keyword.length);
      expect(latin1(result)).toContain(`tEXt${keyword}${blank}`);
      expect(latin1(result)).toContain("Comment\0a harbour");
      expect(chunksOf(result).map((chunk) => chunk.type)).toEqual([
        "IHDR",
        "tEXt",
        "tEXt",
        ...IMAGE_DATA.map(() => "IDAT"),
        "IEND",
      ]);
      expect(chunksOf(result).every((chunk) => chunk.crcOk)).toBe(true);
      expect(await stripped(result)).toBeNull();
    }
  });

  it("removes the EXIF and XMP location of a WebP after its image data", async () => {
    const image = new Uint8Array(3 * 1024 * 1024 + 1).fill(7);
    const file = webp([
      ["VP8 ", image],
      ["EXIF", tiffBlock(camera)],
      ["XMP ", utf8(XMP.replaceAll('"', "'"))],
    ]);
    const result = await stripped(file);
    if (!result) throw new Error("expected removal");
    expect((await readBytes(result))?.gps).toBeUndefined();
    expect((await readBytes(result))?.model).toBe("X-T5");
    expect(latin1(result.subarray(image.length))).not.toMatch(/52,31\.2N|13,24\.6E|345\/10/);
    expect(changedRange(file, result)[0]).toBeGreaterThan(image.length);
  });

  it("removes the EXIF and XMP location of a HEIC, wherever its items are stored", async () => {
    for (const method of [0, 1] as const) {
      const file = heic(tiffBlock(camera), utf8(XMP), method);
      expect((await readBytes(file))?.gps).toBeDefined();
      const result = await stripped(file);
      if (!result) throw new Error("expected removal");
      expect((await readBytes(result))?.gps).toBeUndefined();
      expect((await readBytes(result))?.make).toBe("FUJIFILM");
      expect(latin1(result)).not.toMatch(/52,31\.2N|13,24\.6E|345\/10/);
    }
    // Stored in a way that isn't read: not checked, rather than clean.
    expect(await removeGps(fileOf(heic(tiffBlock(camera), utf8(XMP), 2)))).toBeNull();
  });

  it("removes the EXIF and XMP location of a TIFF", async () => {
    const file = tiffBlock({
      ...camera,
      image: [...camera.image, [0x02bc, { type: "byte", values: [...utf8(XMP)] }]],
    });
    const result = await stripped(file);
    if (!result) throw new Error("expected removal");
    expect((await readBytes(result))?.gps).toBeUndefined();
    expect((await readBytes(result))?.make).toBe("FUJIFILM");
    expect(latin1(result)).not.toMatch(/52,31\.2N|13,24\.6E|345\/10/);
  });

  it("changes nothing in a photo without a location, or in a file that isn't an image", async () => {
    const plain = tiffBlock({ image: camera.image, photo: camera.photo, gps: [] });
    const xmp = '<x:xmpmeta xmp:Rating="5"/>';
    expect(await stripped(jpeg(plain, xmp))).toBeNull();
    expect(await stripped(png(pngChunk("eXIf", plain), pngXmp(utf8(xmp))))).toBeNull();
    expect(await stripped(utf8(`%PDF-1.7 ${XMP}`))).toBeNull();
    expect(await stripped(new Uint8Array())).toBeNull();
  });

  it("blanks positions in XMP whatever their namespace, and nothing else", async () => {
    const packet = [
      '<?xpacket begin="" id="x"?><!-- GPS < here --><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF>',
      "<rdf:Description drone-dji:GpsLatitude=\"+22.5431\" drone-dji:GpsLongtitude='114.0579'",
      ' drone-dji:GimbalYawDegree="+12.30" geo:lat="48.85" tiff:Model="M3 GPS=1">',
      "<Camera:gpsAltitude><rdf:Seq><rdf:li>81.2</rdf:li></rdf:Seq></Camera:gpsAltitude>",
      '<exif:GPSMapDatum rdf:value="WGS-84"/>',
      "<photoshop:City>Berlin</photoshop:City><photoshop:Headline>52.5200, 13.4050</photoshop:Headline>",
      "<Iptc4xmpExt:LocationShown><rdf:Bag><rdf:li Iptc4xmpExt:Sublocation='40.7128,-74.0060'>",
      "<Iptc4xmpExt:CountryName>Germany</Iptc4xmpExt:CountryName>",
      "<rdf:li>N 51\u00b0 28.6</rdf:li></rdf:li></rdf:Bag></Iptc4xmpExt:LocationShown>",
      "<dc:description>Version 52.5200, 13.4050</dc:description>",
      '</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>',
    ].join("");
    const file = jpeg(tiffBlock({ ...camera, gps: [] }), packet);
    const result = await stripped(file);
    if (!result) throw new Error("expected removal");
    const text = new TextDecoder().decode(result);
    for (const gone of [
      ...["22.5431", "114.0579", "48.85", "81.2", "WGS-84", "<Camera:gpsAltitude><", "40.7128"],
      "<photoshop:Headline>52.5200",
      "51\u00b0",
    ]) {
      expect(text).not.toContain(gone);
    }
    for (const kept of [
      'drone-dji:GimbalYawDegree="+12.30"',
      'tiff:Model="M3 GPS=1"',
      "<photoshop:City>Berlin</photoshop:City>",
      "<Iptc4xmpExt:CountryName>Germany</Iptc4xmpExt:CountryName>",
      "<dc:description>Version 52.5200, 13.4050</dc:description>",
      '<?xpacket end="w"?>',
    ]) {
      expect(text).toContain(kept);
    }
    expect(await stripped(result)).toBeNull();
  });

  it("looks through XMP in time that grows with its size, broken or not", async () => {
    const filled = (piece: string) => piece.repeat(Math.ceil((4 * 1024 * 1024) / piece.length));
    const packets = [
      filled("<exif:GPSa>"),
      filled("<exif:GPSa"),
      filled(' exif:GPSa="'),
      filled("<photoshop:a>"),
      filled("<a b='"),
      filled("gps "),
      `<exif:GPSa>${filled("</exif:GPSab>")}`,
      filled('<exif:GPSa b="1">52</exif:GPSa>'),
    ];
    const start = performance.now();
    for (const packet of packets) await removeGps(fileOf(png(pngXmp(utf8(packet)))));
    expect(performance.now() - start).toBeLessThan(2000 * packets.length);
    // An element that never closes isn't taken for a clean one.
    expect(await removeGps(fileOf(png(pngXmp(utf8("<exif:GPSa>52.5")))))).toBeNull();
    expect(await stripped(png(pngXmp(utf8("<dc:title>Harbour"))))).toBeNull();
  });

  it("follows a GPS pointer typed as a directory", async () => {
    const block = tiffBlock(camera);
    const at = [...block.keys()].find((i) => block[i] === 0x25 && block[i + 1] === 0x88) ?? 0;
    block[at + 2] = 13;
    expect((await readBytes(jpeg(block)))?.gps).toBeDefined();
    const result = await stripped(jpeg(block));
    expect(result && (await readBytes(result))?.gps).toBeUndefined();
  });

  it("removes single GPS texts of a PNG", async () => {
    const file = png(
      pngChunk("tEXt", utf8("exif:GPSLatitude\x0052/1, 31/1, 1234/100")),
      pngChunk("tEXt", utf8("exif:Make\0FUJIFILM")),
    );
    const result = await stripped(file);
    if (!result) throw new Error("expected removal");
    expect(latin1(result)).not.toContain("1234/100");
    expect(latin1(result)).toContain("exif:Make\0FUJIFILM");
    expect(chunksOf(result).every((chunk) => chunk.crcOk)).toBe(true);
    expect(await stripped(result)).toBeNull();
  });

  it("finds a JPEG's EXIF after fill bytes, in later images and in an appended video", async () => {
    const photo = jpeg(tiffBlock(camera), XMP);
    const filled = joined([
      photo.subarray(0, 2),
      new Uint8Array(5000).fill(0xff),
      photo.subarray(2),
    ]);
    const clean = jpeg(tiffBlock({ ...camera, gps: [] }));
    const video = joined([
      utf8("....ftypmp42"),
      new Uint8Array([0, 0, 0, 30, 0xa9]),
      utf8("xyz"),
      new Uint8Array([0, 18, 0x15, 0xc7]),
      utf8("+52.5200+013.4100/"),
      utf8("rest"),
    ]);
    const padding = new Uint8Array(3 * 1024 * 1024);
    for (const file of [filled, joined([clean, photo]), joined([clean, padding, photo, video])]) {
      const result = await stripped(file);
      if (!result) throw new Error("expected removal");
      const last = result.subarray(latin1(file).lastIndexOf("Exif") - 6);
      expect((await readBytes(joined([new Uint8Array([0xff, 0xd8]), last])))?.gpsRemoved).toBe(
        true,
      );
      expect(latin1(result)).not.toMatch(/52,31\.2N|\+52\.5200/);
      expect(await stripped(result)).toBeNull();
    }
    expect(await stripped(joined([clean, padding, clean]))).toBeNull();
  });

  it("touches nothing a GPS pointer leads to unless it's a GPS directory of its own", async () => {
    const stale = tiffBlock(camera);
    // GPS tags start at 0 and end at 31: a directory with others isn't one.
    stale[1024 + 2] = 0x40;
    expect(await removeGps(fileOf(stale))).toBeNull();
    // The strip with the picture reaches over the GPS directory.
    const picture = tiffBlock({
      ...camera,
      image: [
        ...camera.image,
        [0x0111, { type: "long", values: [900] }],
        [0x0117, { type: "long", values: [400] }],
      ],
    });
    expect(await removeGps(fileOf(picture))).toBeNull();
    // A pointer past the end leads nowhere.
    const beyond = tiffBlock(camera);
    const at = [...beyond.keys()].find((i) => beyond[i] === 0x25 && beyond[i + 1] === 0x88) ?? 0;
    new DataView(beyond.buffer).setUint32(at + 8, 1 << 24, true);
    expect(await stripped(beyond)).toBeNull();
  });

  it("counts a file as checked only when it could be read", async () => {
    const short = photoFile(1000, async () => new Uint8Array(10));
    await expect(removeGps(short)).rejects.toThrow("couldn't be read");
    const bytes = png(...IMAGE_DATA, pngChunk("eXIf", tiffBlock(camera)));
    const outOfMemory = photoFile(bytes.length, async (start, end) => {
      if (start > 1024 * 1024) throw new RangeError("Array buffer allocation failed");
      return bytes.slice(start, end);
    });
    expect(await removeGps(outOfMemory)).toBeNull();
  });

  it("asks for the bytes of a file in order, once", async () => {
    const bytes = png(...IMAGE_DATA, pngChunk("eXIf", tiffBlock(camera)));
    const asked: [number, number][] = [];
    const file = photoFile(bytes.length, async (start, end) => {
      asked.push([start, end]);
      return bytes.slice(start, end);
    });
    expect(await removeGps(file)).not.toHaveLength(0);
    expect(asked.length).toBeGreaterThan(1);
    for (const [i, [start]] of asked.entries()) {
      expect(start).toBeGreaterThanOrEqual(asked[i - 1]?.[1] ?? 0);
    }
  });

  it("passes on failures to read the file", async () => {
    const file = photoFile(100, async () => {
      throw new Error("offline");
    });
    await expect(removeGps(file)).rejects.toThrow("offline");
  });
});
