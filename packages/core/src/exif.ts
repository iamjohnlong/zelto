import { type Infer, v } from "convex/values";

/**
 * Photo metadata (AST-02, docs/ASSETS.md): reading EXIF (camera, lens, exposure, when the photo
 * was taken, where) from an image, and removing the location (GPS) from a file without changing
 * its length, so a large file is rewritten only where its metadata sits. Files are read in
 * pieces (`PhotoFile`): metadata can come after the image data, far into a large file.
 *
 * EXIF is a TIFF structure. Its container differs per format: a JPEG APP1 segment, a PNG `eXIf`
 * chunk, a WebP `EXIF` chunk, an `Exif` item of HEIC/AVIF, or the whole file for TIFF. XMP sits
 * next to it: an APP1 segment, an `iTXt` chunk, an `XMP ` chunk, a `mime` item or a TIFF tag. A
 * JPEG can hold more images after its first (multi-picture photos), each with its own metadata.
 * Removing GPS empties the GPS directories in place (entries and values become zeros, the
 * directory then has no entries) and blanks the GPS values in XMP. What can't be looked through
 * counts as unchecked (`Unreadable`), never as free of a location.
 */

export const assetGpsV = v.object({
  lat: v.number(),
  lng: v.number(),
  /** Meters above sea level. */
  altitude: v.optional(v.number()),
});

export const assetExifV = v.object({
  make: v.optional(v.string()),
  model: v.optional(v.string()),
  lens: v.optional(v.string()),
  /**
   * When the photo was taken, ISO 8601: with the camera's UTC offset when it recorded one
   * (`2026-05-01T13:45:10+02:00`), else the camera's local time (`2026-05-01T13:45:10`).
   */
  takenAt: v.optional(v.string()),
  /** Seconds. */
  exposureTime: v.optional(v.number()),
  fNumber: v.optional(v.number()),
  iso: v.optional(v.number()),
  /** Millimeters. */
  focalLength: v.optional(v.number()),
  /** EXIF orientation, 1–8. */
  orientation: v.optional(v.number()),
  /** Where it was taken; absent when the file has no location or it was removed. */
  gps: v.optional(assetGpsV),
  /** The location was removed from the file on upload. */
  gpsRemoved: v.optional(v.boolean()),
  /** The file still holds a location that couldn't be removed (it isn't recorded here). */
  gpsInFile: v.optional(v.boolean()),
});
export type AssetExif = Infer<typeof assetExifV>;

/** A file read in pieces: `read` gives the bytes from `start` up to `end`, fewer past its end. */
export interface PhotoFile {
  size: number;
  read: (start: number, end: number) => Promise<Uint8Array>;
}

/** Bytes to write over a file at `at`; the file keeps its length. */
export interface FileEdit {
  at: number;
  bytes: Uint8Array<ArrayBuffer>;
}

type Range = [start: number, end: number];

/** How much of a file is fetched at once: metadata is read a few bytes at a time. */
const WINDOW_BYTES = 2 * 1024 * 1024;
/** The largest metadata block looked through; several copies of one are in memory at a time. */
const MAX_BLOCK_BYTES = 8 * 1024 * 1024;
/** The most metadata blocks, and directories of a TIFF block, looked through. */
const MAX_BLOCKS = 1000;
/** The largest single EXIF value read. */
const MAX_VALUE_BYTES = 64 * 1024;

/**
 * A `PhotoFile` over `read`, which is asked for a window at a time instead of every few bytes, and
 * never again for the bytes at hand: reading on through a file asks for its bytes in order.
 */
export function photoFile(size: number, read: PhotoFile["read"]): PhotoFile {
  let start = 0;
  let bytes: Uint8Array = new Uint8Array();
  const fetchBytes = async (from: number, to: number) => {
    const fetched = await read(from, to);
    if (fetched.length !== to - from) throw new Error("the file couldn't be read to its end");
    return fetched;
  };
  return {
    size,
    read: async (from, to) => {
      const end = Math.min(to, size);
      if (from >= end) return new Uint8Array();
      const have = start + bytes.length;
      if (from < start || end > have) {
        const follows = from >= start && from < have;
        const next = follows ? have : from;
        const fetched = await fetchBytes(next, Math.min(Math.max(end, next + WINDOW_BYTES), size));
        if (follows) {
          const kept = bytes.subarray(from - start);
          const joined = new Uint8Array(kept.length + fetched.length);
          joined.set(kept);
          joined.set(fetched, kept.length);
          bytes = joined;
        } else {
          bytes = fetched;
        }
        start = from;
      }
      return bytes.subarray(from - start, end - start);
    },
  };
}

/** Metadata that can't be looked through: too large, or kept in a way that isn't read here. */
class Unreadable extends Error {}

/** A read past the bytes at hand: the file ends early. */
class EndsEarly extends Error {}

/** Numbers in bytes, bounds checked. */
class Numbers {
  readonly length: number;
  private readonly view: DataView;
  constructor(
    bytes: Uint8Array,
    private readonly little = false,
  ) {
    this.length = bytes.length;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  private within(at: number, size: number): number {
    if (at + size > this.length) throw new EndsEarly();
    return at;
  }

  u8 = (at: number) => this.view.getUint8(this.within(at, 1));
  u16 = (at: number) => this.view.getUint16(this.within(at, 2), this.little);
  u32 = (at: number) => this.view.getUint32(this.within(at, 4), this.little);
  i32 = (at: number) => this.view.getInt32(this.within(at, 4), this.little);

  /** An unsigned integer of 0, 4 or 8 bytes (values over 2^53 don't occur). */
  uint(at: number, size: number): number {
    if (size === 0) return 0;
    if (size === 4) return this.u32(at);
    if (size === 8) return this.u32(at) * 2 ** 32 + this.u32(at + 4);
    throw new Unreadable();
  }
}

const ascii = (bytes: Uint8Array, start: number, length: number) =>
  String.fromCharCode(...bytes.subarray(start, start + length));

/** An EXIF (TIFF) or XMP block of a file, by absolute offsets. */
interface MetadataBlock {
  kind: "exif" | "xmp";
  /** Offset of the TIFF header (`II*\0` or `MM\0*`), or of the text. */
  start: number;
  /** End of the block (exclusive); a cut-off file may end before it. */
  end: number;
  /** PNG: the chunk's offset, whose CRC changes with its data. */
  chunk?: number;
  /**
   * A text that isn't looked through but blanked whole, because it's a location itself,
   * compressed or hex-encoded; `plain` is the edit that makes a compressed PNG text count as
   * uncompressed.
   */
  blanked?: { plain?: FileEdit };
}

function addBlock(blocks: MetadataBlock[], block: MetadataBlock): void {
  if (blocks.length >= MAX_BLOCKS) throw new Unreadable();
  blocks.push(block);
}

/** An EXIF block at `at` (`head` starts there), without the `Exif\0\0` some writers prefix. */
const exifBlock = (head: Uint8Array, at: number, end: number): MetadataBlock => ({
  kind: "exif",
  start: ascii(head, 0, 4) === "Exif" ? at + 6 : at,
  end,
});

const JPEG_XMP = "http://ns.adobe.com/xap/1.0/\0";
const PNG_XMP = "XML:com.adobe.xmp";
/**
 * Keywords of PNG texts that are blanked whole, as ImageMagick writes them: EXIF or XMP in hex, and
 * single GPS values (`exif:GPSLatitude`).
 */
const PNG_BLANKED = /^(?:Raw profile type (?:exif|APP1|app1|xmp)|(?:[\w-]+:)?gps.*)$/i;

/** How much of the bytes between JPEG images is searched at once. */
const SCAN_BYTES = 1024 * 1024;

/**
 * The next `FF D8 FF` (a JPEG's start) from `offset`; null when there's none. In image data `FF` is
 * always followed by a zero or a marker that isn't `D8`. A video appended to the photo (motion
 * photos) keeps where it was taken in a `©xyz` atom: the ones passed on the way are added.
 */
async function nextJpeg(
  file: PhotoFile,
  blocks: MetadataBlock[],
  offset: number,
): Promise<number | null> {
  for (let start = offset; start + 3 <= file.size; start += SCAN_BYTES) {
    // Overlapping the next piece by what a match needs.
    const bytes = await file.read(start, start + SCAN_BYTES + 8);
    let found = -1;
    for (
      let at = bytes.indexOf(0xff);
      at >= 0 && at < SCAN_BYTES;
      at = bytes.indexOf(0xff, at + 1)
    ) {
      if (bytes[at + 1] === 0xd8 && bytes[at + 2] === 0xff) {
        found = at;
        break;
      }
    }
    const end = found < 0 ? SCAN_BYTES : found;
    for (let at = bytes.indexOf(0xa9); at >= 0 && at < end; at = bytes.indexOf(0xa9, at + 1)) {
      // `©xyz`, the text's length, its language, then a text like `+52.5200+013.4100/`.
      if (ascii(bytes, at + 1, 3) !== "xyz" || at + 8 > bytes.length) continue;
      const text = start + at + 8;
      addBlock(blocks, {
        kind: "xmp",
        start: text,
        end: text + new Numbers(bytes).u16(at + 4),
        blanked: {},
      });
    }
    if (found >= 0) return start + found;
  }
  return null;
}

/** The metadata segments of one JPEG from `offset`, after its start; where its image data begins. */
async function jpegSegments(
  file: PhotoFile,
  blocks: MetadataBlock[],
  from: number,
): Promise<number> {
  let offset = from;
  while (offset + 4 <= file.size) {
    const head = await file.read(offset, offset + 4096);
    if (head[0] !== 0xff) return offset;
    // Any number of fill bytes may come before a marker.
    let fill = 0;
    while (head[fill + 1] === 0xff) fill++;
    if (fill > 0) {
      offset += fill;
      continue;
    }
    const marker = head[1] ?? 0;
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      offset += 2;
      continue;
    }
    // Start of scan (image data follows) or end of image.
    if (marker === 0xda || marker === 0xd9) return offset;
    const end = offset + 2 + new Numbers(head).u16(2);
    if (marker === 0xe1 && ascii(head, 4, 6) === "Exif\0\0") {
      addBlock(blocks, { kind: "exif", start: offset + 10, end });
    } else if (marker === 0xe1 && ascii(head, 4, JPEG_XMP.length) === JPEG_XMP) {
      addBlock(blocks, { kind: "xmp", start: offset + 4 + JPEG_XMP.length, end });
    }
    offset = Math.max(end, offset + 2);
  }
  return offset;
}

/** The blocks of a JPEG and of every JPEG after it in the file. */
async function jpegBlocks(file: PhotoFile, blocks: MetadataBlock[]): Promise<void> {
  let image: number | null = 0;
  while (image !== null) {
    const data = await jpegSegments(file, blocks, image + 2);
    image = await nextJpeg(file, blocks, data);
  }
}

/** PNG metadata chunks may come before or after the image data. */
async function pngBlocks(file: PhotoFile, blocks: MetadataBlock[]): Promise<void> {
  let offset = 8;
  while (offset + 8 <= file.size) {
    const head = await file.read(offset, offset + 1024);
    const type = ascii(head, 4, 4);
    if (type === "IEND") return;
    const end = offset + 8 + new Numbers(head).u32(0);
    if (type === "eXIf") {
      addBlock(blocks, { ...exifBlock(head.subarray(8), offset + 8, end), chunk: offset });
    } else if (type === "iTXt" || type === "tEXt" || type === "zTXt") {
      const keyword = cString(head, 8);
      const raw = PNG_BLANKED.test(keyword);
      const rest = 8 + keyword.length + 1;
      if (type === "iTXt" && (raw || keyword === PNG_XMP)) {
        // Keyword, compression flag and method, language, translated keyword, text.
        const text = head.indexOf(0, head.indexOf(0, rest + 2) + 1) + 1;
        const compressed = head[rest] !== 0;
        const plain = { at: offset + rest, bytes: new Uint8Array(1) };
        addBlock(blocks, {
          kind: "xmp",
          start: Math.min(offset + Math.max(text, rest + 2), end),
          end,
          chunk: offset,
          ...(raw || compressed ? { blanked: compressed ? { plain } : {} } : {}),
        });
      } else if (raw) {
        // Keyword, then the text (`tEXt`), or the compression method and the compressed text
        // (`zTXt`, which becomes a `tEXt`).
        const plain = { at: offset + 4, bytes: new Uint8Array([0x74, 0x45]) };
        addBlock(blocks, {
          kind: "xmp",
          start: Math.min(offset + rest, end),
          end,
          chunk: offset,
          blanked: type === "zTXt" ? { plain } : {},
        });
      }
    }
    offset = end + 4;
  }
}

async function webpBlocks(file: PhotoFile, blocks: MetadataBlock[]): Promise<void> {
  let offset = 12;
  while (offset + 8 <= file.size) {
    const head = await file.read(offset, offset + 12);
    const type = ascii(head, 0, 4);
    const start = offset + 8;
    const end = start + new Numbers(head, true).u32(4);
    if (type === "EXIF") addBlock(blocks, exifBlock(head.subarray(8), start, end));
    if (type === "XMP ") addBlock(blocks, { kind: "xmp", start, end });
    offset = end + ((end - start) % 2);
  }
}

/** The text at `at` up to its NUL. */
function cString(bytes: Uint8Array, at: number): string {
  const end = bytes.indexOf(0, at);
  return ascii(bytes, at, (end < 0 ? bytes.length : end) - at);
}

/** The metadata items a HEIC/AVIF `iinf` box names, by item id. */
function heifItems(bytes: Uint8Array, box: number, end: number): Map<number, "exif" | "xmp"> {
  const numbers = new Numbers(bytes);
  const items = new Map<number, "exif" | "xmp">();
  const version = numbers.u8(box + 8);
  const count = version === 0 ? numbers.u16(box + 12) : numbers.u32(box + 12);
  let entry = box + 12 + (version === 0 ? 2 : 4);
  for (let i = 0; i < count && entry + 8 <= end; i++) {
    const entrySize = numbers.u32(entry);
    const entryVersion = numbers.u8(entry + 8);
    if (entryVersion >= 2) {
      const wide = entryVersion === 3;
      const itemId = wide ? numbers.u32(entry + 12) : numbers.u16(entry + 12);
      const typeAt = entry + 12 + (wide ? 4 : 2) + 2;
      const type = ascii(bytes, typeAt, 4);
      if (type === "Exif") items.set(itemId, "exif");
      if (type === "mime") {
        const name = cString(bytes, typeAt + 4);
        const contentType = cString(bytes, typeAt + 4 + name.length + 1);
        if (contentType === "application/rdf+xml") items.set(itemId, "xmp");
      }
    }
    if (entrySize < 8) break;
    entry += entrySize;
  }
  return items;
}

/** Where the metadata items of a `meta` box (at `metaAt` in the file) are, by absolute offsets. */
function heifLocations(
  meta: Uint8Array,
  metaAt: number,
  fileSize: number,
): { kind: "exif" | "xmp"; start: number; end: number }[] {
  const numbers = new Numbers(meta);
  let items = new Map<number, "exif" | "xmp">();
  const boxes: Record<string, { start: number; end: number }> = {};
  for (let box = 12; box + 8 <= meta.length; ) {
    const size = numbers.u32(box) || meta.length - box;
    const type = ascii(meta, box + 4, 4);
    if (size < 8) throw new Unreadable();
    if (type === "iinf") items = heifItems(meta, box, box + size);
    boxes[type] = { start: box, end: box + size };
    box += size;
  }
  if (items.size === 0) return [];
  const { iloc, idat } = boxes;
  if (!iloc) throw new Unreadable();
  const found: { kind: "exif" | "xmp"; start: number; end: number }[] = [];
  const version = numbers.u8(iloc.start + 8);
  let at = iloc.start + 12;
  const sizes = numbers.u16(at);
  const offsetSize = sizes >> 12;
  const lengthSize = (sizes >> 8) & 0xf;
  const baseOffsetSize = (sizes >> 4) & 0xf;
  const indexSize = version === 1 || version === 2 ? sizes & 0xf : 0;
  at += 2;
  const count = version < 2 ? numbers.u16(at) : numbers.u32(at);
  at += version < 2 ? 2 : 4;
  for (let i = 0; i < count && at < iloc.end; i++) {
    const itemId = version < 2 ? numbers.u16(at) : numbers.u32(at);
    at += version < 2 ? 2 : 4;
    let method = 0;
    if (version === 1 || version === 2) {
      method = numbers.u16(at) & 0xf;
      at += 2;
    }
    const otherFile = numbers.u16(at) !== 0;
    at += 2;
    const base = numbers.uint(at, baseOffsetSize);
    at += baseOffsetSize;
    const extents = numbers.u16(at);
    at += 2;
    const kind = items.get(itemId);
    // In the file itself (construction method 0) or in this box's `idat` (1).
    const from =
      method === 0
        ? { start: 0, end: fileSize }
        : method === 1 && idat
          ? { start: metaAt + idat.start + 8, end: metaAt + idat.end }
          : null;
    const pieces: Range[] = [];
    for (let e = 0; e < extents; e++) {
      at += indexSize;
      const offset = numbers.uint(at, offsetSize);
      at += offsetSize;
      const length = numbers.uint(at, lengthSize);
      at += lengthSize;
      if (!kind) continue;
      if (!from || otherFile) throw new Unreadable();
      const start = from.start + base + offset;
      const end = length === 0 ? from.end : start + length;
      const last = pieces.at(-1);
      // Pieces that follow each other are one; an item in scattered pieces isn't read.
      if (last && last[1] !== start) throw new Unreadable();
      pieces.push([last?.[0] ?? start, end]);
    }
    const place = pieces.at(-1);
    if (kind && place) found.push({ kind, start: place[0], end: place[1] });
  }
  return found;
}

/**
 * HEIC/AVIF (ISO base media): the `Exif` and XMP items named in `meta/iinf` and placed by
 * `meta/iloc`. EXIF data starts with a 4-byte offset to the TIFF header.
 */
async function heifBlocks(file: PhotoFile, blocks: MetadataBlock[]): Promise<void> {
  // The type box names what the file is: videos have the same structure, and other `meta` boxes.
  const type = await file.read(0, 256);
  const brands = ascii(type, 8, Math.min(new Numbers(type).u32(0), 256) - 8);
  if (!/mif1|msf1|he[iv][cxms]|avi[fs]/.test(brands)) return;
  let offset = 0;
  while (offset + 8 <= file.size) {
    const head = await file.read(offset, offset + 16);
    const numbers = new Numbers(head);
    // 0: to the end of the file; 1: a 64-bit size follows the type.
    const short = numbers.u32(0);
    const size = short === 0 ? file.size - offset : short === 1 ? numbers.uint(8, 8) : short;
    if (size < 8) return;
    if (ascii(head, 4, 4) !== "meta") {
      offset += size;
      continue;
    }
    if (size > MAX_BLOCK_BYTES || short === 1) throw new Unreadable();
    const meta = (await file.read(offset, offset + size)).slice();
    let places: ReturnType<typeof heifLocations>;
    try {
      places = heifLocations(meta, offset, file.size);
    } catch (error) {
      if (error instanceof EndsEarly) throw new Unreadable();
      throw error;
    }
    for (const { kind, start, end } of places) {
      const tiff =
        kind === "exif" ? start + 4 + new Numbers(await file.read(start, start + 4)).u32(0) : start;
      addBlock(blocks, { kind, start: tiff, end });
    }
    return;
  }
}

/** Metadata blocks found, by file: the same file is asked for its EXIF and its location. */
const blocksOf = new WeakMap<PhotoFile, Promise<MetadataBlock[]>>();

/** The metadata blocks of an image, told by its own signature; none for any other file. */
function metadataBlocks(file: PhotoFile): Promise<MetadataBlock[]> {
  let blocks = blocksOf.get(file);
  if (!blocks) {
    blocks = findBlocks(file);
    blocksOf.set(file, blocks);
  }
  return blocks;
}

async function findBlocks(file: PhotoFile): Promise<MetadataBlock[]> {
  const blocks: MetadataBlock[] = [];
  const head = (await file.read(0, 12)).slice();
  const signature = ascii(head, 0, 4);
  try {
    if (head[0] === 0xff && head[1] === 0xd8) await jpegBlocks(file, blocks);
    else if (signature === "\x89PNG") await pngBlocks(file, blocks);
    else if (signature === "RIFF" && ascii(head, 8, 4) === "WEBP") await webpBlocks(file, blocks);
    else if (ascii(head, 4, 4) === "ftyp") await heifBlocks(file, blocks);
    else if (signature === "II*\0" || signature === "MM\0*") {
      addBlock(blocks, { kind: "exif", start: 0, end: file.size });
    }
  } catch (error) {
    // The file ends there: the blocks before that count.
    if (!(error instanceof EndsEarly)) throw error;
  }
  return blocks;
}

const TYPE_SIZES: Record<number, number> = {
  1: 1,
  2: 1,
  3: 2,
  4: 4,
  5: 8,
  6: 1,
  7: 1,
  8: 2,
  9: 4,
  10: 8,
  11: 4,
  12: 8,
  // A directory's offset, as some writers type it.
  13: 4,
};

interface IfdEntry {
  tag: number;
  type: number;
  count: number;
  /** Absolute offset of the value (inline or out of line). */
  at: number;
}

const valueBytes = (entry: IfdEntry) => (TYPE_SIZES[entry.type] ?? 0) * entry.count;

interface Directory {
  entries: IfdEntry[];
  /** The bytes of its entry count and entries. */
  start: number;
  end: number;
  /** The next directory's offset, relative to the block; 0 for none. */
  next: number;
  get: (tag: number) => IfdEntry | undefined;
}

/** A TIFF block's directories, with byte order and bounds checked. */
class Tiff {
  private constructor(
    private readonly file: PhotoFile,
    readonly start: number,
    readonly end: number,
    private readonly little: boolean,
    /** The first directory's offset, relative to the block. */
    readonly firstIfd: number,
  ) {}

  /** Null when the block doesn't start with a TIFF header. */
  static async open(file: PhotoFile, block: MetadataBlock): Promise<Tiff | null> {
    const head = await file.read(block.start, block.start + 8);
    const order = ascii(head, 0, 2);
    if (order !== "II" && order !== "MM") return null;
    const little = order === "II";
    const end = Math.min(block.end, file.size);
    return new Tiff(file, block.start, end, little, new Numbers(head, little).u32(4));
  }

  /** The directory at an offset (relative to the block, as TIFF stores them); null for none. */
  async directory(ifd: number): Promise<Directory | null> {
    const start = this.start + ifd;
    if (ifd < 8 || start + 2 > this.end) return null;
    const count = new Numbers(await this.file.read(start, start + 2), this.little).u16(0);
    const end = Math.min(start + 2 + count * 12, this.end);
    // The offset of the next directory follows the entries.
    const table = new Numbers(
      await this.file.read(start + 2, Math.min(end + 4, this.end)),
      this.little,
    );
    const entries: IfdEntry[] = [];
    for (let row = 0; row < count * 12 && row + 12 <= table.length; row += 12) {
      const entry: IfdEntry = {
        tag: table.u16(row),
        type: table.u16(row + 2),
        count: table.u32(row + 4),
        at: start + 2 + row + 8,
      };
      if (valueBytes(entry) > 4) entry.at = this.start + table.u32(row + 8);
      entries.push(entry);
    }
    const next = table.length >= count * 12 + 4 ? table.u32(count * 12) : 0;
    const get = (tag: number) => entries.findLast((entry) => entry.tag === tag);
    return { entries, start, end, next, get };
  }

  /** The first directory and those it leads to: further images, EXIF and sub-directories. */
  async directories(): Promise<Directory[]> {
    const found: Directory[] = [];
    const offsets = [this.firstIfd];
    const seen: Record<number, true> = {};
    for (let offset = offsets.shift(); offset !== undefined; offset = offsets.shift()) {
      if (seen[offset]) continue;
      seen[offset] = true;
      const directory = await this.directory(offset);
      if (!directory) continue;
      if (found.length >= MAX_BLOCKS) throw new Unreadable();
      found.push(directory);
      offsets.push(directory.next);
      for (const tag of [TAG.exifIfd, TAG.subIfds]) {
        offsets.push(...(await this.numbers(directory.get(tag))));
      }
    }
    return found;
  }

  private async value(
    entry: IfdEntry | undefined,
    limit = MAX_VALUE_BYTES,
  ): Promise<Uint8Array | null> {
    if (!entry) return null;
    const size = valueBytes(entry);
    if (size > limit || entry.at + size > this.end) return null;
    return await this.file.read(entry.at, entry.at + size);
  }

  async text(entry: IfdEntry | undefined): Promise<string | undefined> {
    const bytes = entry?.type === 2 ? await this.value(entry) : null;
    if (!bytes) return undefined;
    const text = new TextDecoder("utf-8", { fatal: false })
      .decode(bytes)
      .replace(/\0[\s\S]*$/, "")
      .trim();
    return text || undefined;
  }

  async numbers(entry: IfdEntry | undefined, limit = MAX_VALUE_BYTES): Promise<number[]> {
    const bytes = await this.value(entry, limit);
    if (!entry || !bytes) return [];
    const numbers = new Numbers(bytes, this.little);
    const ratio = (value: number, denominator: number) =>
      denominator === 0 ? Number.NaN : value / denominator;
    const values: number[] = [];
    for (let i = 0; i < entry.count; i++) {
      const at = i * (TYPE_SIZES[entry.type] ?? 0);
      switch (entry.type) {
        case 1:
        case 7:
          values.push(numbers.u8(at));
          break;
        case 3:
          values.push(numbers.u16(at));
          break;
        case 4:
        case 13:
          values.push(numbers.u32(at));
          break;
        case 5:
          values.push(ratio(numbers.u32(at), numbers.u32(at + 4)));
          break;
        case 10:
          values.push(ratio(numbers.i32(at), numbers.i32(at + 4)));
          break;
        default:
          return [];
      }
    }
    return values;
  }

  async number(entry: IfdEntry | undefined): Promise<number | undefined> {
    const value = (await this.numbers(entry))[0];
    return value !== undefined && Number.isFinite(value) ? value : undefined;
  }
}

const TAG = {
  xmp: 0x02bc,
  stripOffsets: 0x0111,
  stripBytes: 0x0117,
  tileOffsets: 0x0144,
  tileBytes: 0x0145,
  subIfds: 0x014a,
  jpegOffset: 0x0201,
  jpegBytes: 0x0202,
  make: 0x010f,
  model: 0x0110,
  orientation: 0x0112,
  dateTime: 0x0132,
  exifIfd: 0x8769,
  gpsIfd: 0x8825,
  exposureTime: 0x829a,
  fNumber: 0x829d,
  iso: 0x8827,
  dateTimeOriginal: 0x9003,
  offsetTimeOriginal: 0x9011,
  focalLength: 0x920a,
  lensMake: 0xa433,
  lensModel: 0xa434,
  gpsLatRef: 0x0001,
  gpsLat: 0x0002,
  gpsLngRef: 0x0003,
  gpsLng: 0x0004,
  gpsAltRef: 0x0005,
  gpsAlt: 0x0006,
} as const;

/** `2026:05:01 13:45:10` (+ `+02:00`) as ISO 8601; undefined for blanks and nonsense. */
function isoTime(value: string | undefined, offset: string | undefined): string | undefined {
  const match = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(value ?? "");
  if (!match || match[1] === "0000") return undefined;
  const local = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}`;
  if (Number.isNaN(Date.parse(`${local}Z`))) return undefined;
  return offset && /^[+-]\d{2}:\d{2}$/.test(offset) ? `${local}${offset}` : local;
}

const rounded = (value: number, digits: number) => {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
};

/** Degrees, minutes, seconds (and N/S/E/W) as signed decimal degrees. */
function degrees(parts: number[], ref: string | undefined, limit: number): number | undefined {
  const [deg, min = 0, sec = 0] = parts;
  if (deg === undefined || ![deg, min, sec].every(Number.isFinite)) return undefined;
  const value = (deg + min / 60 + sec / 3600) * (ref === "S" || ref === "W" ? -1 : 1);
  return Math.abs(value) <= limit ? rounded(value, 7) : undefined;
}

/**
 * The photo metadata of an image; null when there is none. Parsing is defensive: a broken
 * directory gives fewer fields, never an error.
 */
export async function readExif(file: PhotoFile): Promise<AssetExif | null> {
  try {
    const block = (await metadataBlocks(file)).find((candidate) => candidate.kind === "exif");
    if (!block) return null;
    const tiff = await Tiff.open(file, block);
    const image = await tiff?.directory(tiff.firstIfd);
    if (!tiff || !image) return null;
    const exifIfd = await tiff.number(image.get(TAG.exifIfd));
    const photo = exifIfd ? await tiff.directory(exifIfd) : null;
    const gpsIfd = await tiff.number(image.get(TAG.gpsIfd));
    const gps = gpsIfd ? await tiff.directory(gpsIfd) : null;
    const exif: AssetExif = {};
    const set = <K extends keyof AssetExif>(key: K, value: AssetExif[K] | undefined) => {
      if (value !== undefined) exif[key] = value;
    };
    set("make", await tiff.text(image.get(TAG.make)));
    set("model", await tiff.text(image.get(TAG.model)));
    const lensMake = await tiff.text(photo?.get(TAG.lensMake));
    const lensModel = await tiff.text(photo?.get(TAG.lensModel));
    set(
      "lens",
      lensModel && lensMake && !lensModel.startsWith(lensMake)
        ? `${lensMake} ${lensModel}`
        : lensModel,
    );
    set(
      "takenAt",
      isoTime(
        (await tiff.text(photo?.get(TAG.dateTimeOriginal))) ??
          (await tiff.text(image.get(TAG.dateTime))),
        await tiff.text(photo?.get(TAG.offsetTimeOriginal)),
      ),
    );
    const exposure = await tiff.number(photo?.get(TAG.exposureTime));
    set("exposureTime", exposure !== undefined && exposure > 0 ? exposure : undefined);
    const fNumber = await tiff.number(photo?.get(TAG.fNumber));
    set("fNumber", fNumber !== undefined && fNumber > 0 ? rounded(fNumber, 1) : undefined);
    set("iso", await tiff.number(photo?.get(TAG.iso)));
    const focal = await tiff.number(photo?.get(TAG.focalLength));
    set("focalLength", focal !== undefined && focal > 0 ? rounded(focal, 1) : undefined);
    const orientation = await tiff.number(image.get(TAG.orientation));
    set(
      "orientation",
      orientation && orientation >= 1 && orientation <= 8 ? orientation : undefined,
    );
    const lat = degrees(
      await tiff.numbers(gps?.get(TAG.gpsLat)),
      await tiff.text(gps?.get(TAG.gpsLatRef)),
      90,
    );
    const lng = degrees(
      await tiff.numbers(gps?.get(TAG.gpsLng)),
      await tiff.text(gps?.get(TAG.gpsLngRef)),
      180,
    );
    if (lat !== undefined && lng !== undefined && !(lat === 0 && lng === 0)) {
      const altitude = await tiff.number(gps?.get(TAG.gpsAlt));
      const below = (await tiff.number(gps?.get(TAG.gpsAltRef))) === 1;
      exif.gps = {
        lat,
        lng,
        ...(altitude !== undefined ? { altitude: rounded(below ? -altitude : altitude, 1) } : {}),
      };
    }
    // An empty GPS directory is what `removeGps` leaves: the location was removed.
    if (gps?.entries.length === 0) exif.gpsRemoved = true;
    return Object.keys(exif).length > 0 ? exif : null;
  } catch (error) {
    // A block that ends early; failures to read the file aren't swallowed.
    if (error instanceof EndsEarly || error instanceof Unreadable) return null;
    throw error;
  }
}

/** CRC-32 (PNG chunks). */
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Names of XMP properties that hold a position, whatever their namespace. */
const POSITION_NAME = /^(?:gps|(?:lat|lon|long|latitude|longitude|longtitude)$)/i;
/** Namespaces whose properties name places; their values are blanked when they are positions. */
const PLACE_PREFIX = /^(?:photoshop|Iptc4xmp(?:Core|Ext))$/i;
/** A pair of decimal degrees, or degrees with a sign (in UTF-8 bytes read as Latin-1). */
const POSITION_VALUE =
  /[+-]?\d{1,3}\.\d{2,15}\s{0,3}[NSns]?\s{0,3}(?:[,;/ ]\s{0,3}[+-]?|[+-])\d{1,3}\.\d{2,15}|\d{1,3}(?:\.\d{1,15})?\s?\u00c2?\u00b0/;

const splitName = (name: string) => {
  const colon = name.lastIndexOf(":");
  return { prefix: name.slice(0, Math.max(colon, 0)), local: name.slice(colon + 1) };
};

/** Where `</name>` starts from `from`, or -1. */
function closingTag(text: string, name: string, from: number): number {
  for (let at = text.indexOf(`</${name}`, from); at >= 0; ) {
    const next = text.charAt(at + 2 + name.length);
    if (next === ">" || /\s/.test(next)) return at;
    at = text.indexOf(`</${name}`, at + 2);
  }
  return -1;
}

/**
 * The parts of an XMP packet that hold a position, as [start, end). Walks the text once: every
 * search starts where the last one ended. A packet that breaks off is read up to there, unless
 * the rest still names a position.
 */
function xmpPositions(text: string): Range[] {
  const found: Range[] = [];
  const blank = (start: number, end: number) => {
    if (/\S/.test(text.slice(start, end))) found.push([start, end]);
  };
  const blankPosition = (start: number, end: number) => {
    if (POSITION_VALUE.test(text.slice(start, end))) found.push([start, end]);
  };
  const breaksOff = (from: number) => {
    if (/gps|latitude|longt?itude/i.test(text.slice(from))) throw new Unreadable();
    return found;
  };
  const skip = (at: number, pattern: RegExp) => {
    pattern.lastIndex = at;
    return pattern.exec(text)?.index ?? text.length;
  };
  /** How far the element of a place reaches that the walk is in. */
  let placeEnd = 0;
  for (let pos = 0; ; ) {
    const open = text.indexOf("<", pos);
    if (pos < placeEnd) blankPosition(pos, open < 0 ? text.length : open);
    if (open < 0) return found;
    const markup = [
      ["<!--", "-->"],
      ["<![CDATA[", "]]>"],
      ["<?", "?>"],
      ["</", ">"],
    ].find(([start = ""]) => text.startsWith(start, open));
    if (markup) {
      const [start = "", end = ""] = markup;
      const at = text.indexOf(end, open + start.length);
      if (at < 0) return breaksOff(open);
      pos = at + end.length;
      continue;
    }
    let at = skip(open + 1, /[\s/>=<]/g);
    const name = text.slice(open + 1, at);
    if (!name) {
      pos = open + 1;
      continue;
    }
    const { prefix, local } = splitName(name);
    const isPosition = POSITION_NAME.test(local);
    const isPlace = PLACE_PREFIX.test(prefix);
    // Attributes, up to the tag's end.
    for (;;) {
      at = skip(at, /[^\s/]/g);
      if (at >= text.length) return breaksOff(open);
      if (text[at] === ">") break;
      const nameEnd = skip(at, /[\s/>=]/g);
      const attribute = splitName(text.slice(at, nameEnd));
      at = skip(nameEnd, /\S/g);
      if (text[at] !== "=") {
        at = Math.max(at, nameEnd);
        continue;
      }
      at = skip(at + 1, /\S/g);
      const quote = text[at];
      if (quote !== '"' && quote !== "'") continue;
      const end = text.indexOf(quote, at + 1);
      if (end < 0) return breaksOff(open);
      if (POSITION_NAME.test(attribute.local) || (isPosition && attribute.local === "value")) {
        blank(at + 1, end);
      } else if (isPlace || PLACE_PREFIX.test(attribute.prefix) || at < placeEnd) {
        blankPosition(at + 1, end);
      }
      at = end + 1;
    }
    pos = at + 1;
    if (text[at - 1] === "/") continue;
    if (isPosition) {
      const end = closingTag(text, name, pos);
      if (end < 0) return breaksOff(open);
      // Nested markup (rdf:Seq) goes too: spaces keep the XML well formed.
      blank(pos, end);
      pos = end;
    } else if (isPlace && pos >= placeEnd) {
      placeEnd = closingTag(text, name, pos);
      if (placeEnd < 0) return breaksOff(open);
    }
  }
}

/** Blanks the positions in an XMP packet. */
async function xmpEdits(file: PhotoFile, start: number, end: number): Promise<FileEdit[]> {
  if (Math.min(end, file.size) - start > MAX_BLOCK_BYTES) throw new Unreadable();
  // Latin-1 keeps one character per byte, so offsets in the text are offsets in the file.
  const text = new TextDecoder("latin1").decode(await file.read(start, end));
  return xmpPositions(text).map(([from, to]) => ({
    at: start + from,
    bytes: new Uint8Array(to - from).fill(0x20),
  }));
}

/** What the directories of a block other than GPS ones take: themselves, their values, pictures. */
async function takenRanges(tiff: Tiff, directories: readonly Directory[]): Promise<Range[]> {
  const ranges: Range[] = [[tiff.start, tiff.start + 8]];
  for (const directory of directories) {
    ranges.push([directory.start, directory.end]);
    for (const entry of directory.entries) {
      const size = valueBytes(entry);
      if (size > 4 && entry.at + size <= tiff.end) ranges.push([entry.at, entry.at + size]);
    }
    // Only a TIFF file holds its picture; EXIF in other files may keep the offsets of a former one.
    const pictures = [
      [TAG.jpegOffset, TAG.jpegBytes],
      ...(tiff.start === 0
        ? [
            [TAG.stripOffsets, TAG.stripBytes],
            [TAG.tileOffsets, TAG.tileBytes],
          ]
        : []),
    ] as const;
    for (const [offsetsTag = 0, bytesTag = 0] of pictures) {
      const sizes = await tiff.numbers(directory.get(bytesTag), MAX_BLOCK_BYTES);
      const offsets = await tiff.numbers(directory.get(offsetsTag), MAX_BLOCK_BYTES);
      for (const [i, offset] of offsets.entries()) {
        ranges.push([tiff.start + offset, tiff.start + offset + (sizes[i] ?? 0)]);
      }
    }
  }
  return ranges;
}

/**
 * Empties the GPS directories of an EXIF block, and blanks the positions of an XMP packet in it. A
 * pointer to something that isn't a GPS directory, or to bytes something else uses, makes the
 * block unreadable: what it points at isn't touched.
 */
async function exifEdits(file: PhotoFile, block: MetadataBlock): Promise<FileEdit[]> {
  const edits: FileEdit[] = [];
  try {
    const tiff = await Tiff.open(file, block);
    if (!tiff) return edits;
    const directories = await tiff.directories();
    let taken: Range[] | null = null;
    for (const directory of directories) {
      const xmp = directory.get(TAG.xmp);
      if (xmp) edits.push(...(await xmpEdits(file, xmp.at, xmp.at + valueBytes(xmp))));
      const pointer = await tiff.number(directory.get(TAG.gpsIfd));
      const gps = pointer ? await tiff.directory(pointer) : null;
      if (!gps || gps.entries.length === 0) continue;
      const ranges: Range[] = [[gps.start, gps.end]];
      for (const entry of gps.entries) {
        // GPS tags are 0 to 31.
        if (entry.tag > 31 || !TYPE_SIZES[entry.type]) throw new Unreadable();
        const size = valueBytes(entry);
        if (size > 4 && entry.at + size <= tiff.end) ranges.push([entry.at, entry.at + size]);
      }
      taken ??= await takenRanges(tiff, directories);
      for (const [start, end] of ranges) {
        if (end - start > MAX_BLOCK_BYTES || taken.some(([from, to]) => from < end && start < to)) {
          throw new Unreadable();
        }
        edits.push({ at: start, bytes: new Uint8Array(end - start) });
      }
    }
  } catch (error) {
    // The file ends there: nothing after that is readable.
    if (!(error instanceof EndsEarly)) throw error;
  }
  return edits;
}

/** The new CRC of a PNG chunk whose data `edits` change. */
async function crcEdit(
  file: PhotoFile,
  chunk: number,
  end: number,
  edits: readonly FileEdit[],
): Promise<FileEdit[]> {
  if (end + 4 > file.size) return [];
  if (end - chunk > MAX_BLOCK_BYTES) throw new Unreadable();
  // The CRC covers the chunk's type and data.
  const data = (await file.read(chunk + 4, end)).slice();
  for (const edit of edits) data.set(edit.bytes, edit.at - chunk - 4);
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, crc32(data));
  return [{ at: end, bytes }];
}

/** Edits by offset, overlapping ones as one. */
function merged(edits: FileEdit[]): FileEdit[] {
  const result: FileEdit[] = [];
  for (const edit of edits.sort((a, b) => a.at - b.at)) {
    const last = result.at(-1);
    if (!last || edit.at >= last.at + last.bytes.length) {
      result.push({ ...edit });
      continue;
    }
    const offset = edit.at - last.at;
    const bytes = new Uint8Array(Math.max(last.bytes.length, offset + edit.bytes.length));
    bytes.set(last.bytes);
    bytes.set(edit.bytes, offset);
    last.bytes = bytes;
  }
  return result;
}

/**
 * The edits that remove the location from an image, in file order: the values and
 * entries of GPS directories become zeros (they then list nothing) and positions in XMP become
 * spaces, so the file keeps its length and the rest its bytes. Metadata a PNG keeps compressed or
 * hex-encoded in a text is blanked whole. Empty when there's no location; null when the file
 * couldn't be checked, because a metadata block is too large, broken or kept in a way that isn't
 * read here.
 */
export async function removeGps(file: PhotoFile): Promise<FileEdit[] | null> {
  const edits: FileEdit[] = [];
  try {
    for (const block of await metadataBlocks(file)) {
      const { kind, start, chunk, blanked } = block;
      const end = Math.min(block.end, file.size);
      let found: FileEdit[];
      if (blanked) {
        if (end - start > MAX_BLOCK_BYTES) throw new Unreadable();
        const text = await file.read(start, end);
        // Blanked before.
        if (!blanked.plain && text.every((byte) => byte === 0x20)) continue;
        found = [
          ...(blanked.plain ? [blanked.plain] : []),
          { at: start, bytes: new Uint8Array(text.length).fill(0x20) },
        ];
      } else {
        found = kind === "xmp" ? await xmpEdits(file, start, end) : await exifEdits(file, block);
      }
      if (found.length > 0 && chunk !== undefined) {
        found.push(...(await crcEdit(file, chunk, block.end, found)));
      }
      edits.push(...found);
    }
  } catch (error) {
    // Running out of memory (a RangeError) leaves the file unchecked too.
    if (error instanceof Unreadable || error instanceof RangeError) return null;
    throw error;
  }
  return merged(edits);
}
