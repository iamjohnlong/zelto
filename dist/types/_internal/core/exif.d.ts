import { type Infer } from "convex/values";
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
export declare const assetGpsV: import("convex/values").VObject<{
    altitude?: number | undefined;
    lat: number;
    lng: number;
}, {
    lat: import("convex/values").VFloat64<number, "required">;
    lng: import("convex/values").VFloat64<number, "required">;
    /** Meters above sea level. */
    altitude: import("convex/values").VFloat64<number | undefined, "optional">;
}, "required", "altitude" | "lat" | "lng">;
export declare const assetExifV: import("convex/values").VObject<{
    exposureTime?: number | undefined;
    fNumber?: number | undefined;
    focalLength?: number | undefined;
    gps?: {
        altitude?: number | undefined;
        lat: number;
        lng: number;
    } | undefined;
    gpsInFile?: boolean | undefined;
    gpsRemoved?: boolean | undefined;
    iso?: number | undefined;
    lens?: string | undefined;
    make?: string | undefined;
    model?: string | undefined;
    orientation?: number | undefined;
    takenAt?: string | undefined;
}, {
    make: import("convex/values").VString<string | undefined, "optional">;
    model: import("convex/values").VString<string | undefined, "optional">;
    lens: import("convex/values").VString<string | undefined, "optional">;
    /**
     * When the photo was taken, ISO 8601: with the camera's UTC offset when it recorded one
     * (`2026-05-01T13:45:10+02:00`), else the camera's local time (`2026-05-01T13:45:10`).
     */
    takenAt: import("convex/values").VString<string | undefined, "optional">;
    /** Seconds. */
    exposureTime: import("convex/values").VFloat64<number | undefined, "optional">;
    fNumber: import("convex/values").VFloat64<number | undefined, "optional">;
    iso: import("convex/values").VFloat64<number | undefined, "optional">;
    /** Millimeters. */
    focalLength: import("convex/values").VFloat64<number | undefined, "optional">;
    /** EXIF orientation, 1–8. */
    orientation: import("convex/values").VFloat64<number | undefined, "optional">;
    /** Where it was taken; absent when the file has no location or it was removed. */
    gps: import("convex/values").VObject<{
        altitude?: number | undefined;
        lat: number;
        lng: number;
    } | undefined, {
        lat: import("convex/values").VFloat64<number, "required">;
        lng: import("convex/values").VFloat64<number, "required">;
        /** Meters above sea level. */
        altitude: import("convex/values").VFloat64<number | undefined, "optional">;
    }, "optional", "altitude" | "lat" | "lng">;
    /** The location was removed from the file on upload. */
    gpsRemoved: import("convex/values").VBoolean<boolean | undefined, "optional">;
    /** The file still holds a location that couldn't be removed (it isn't recorded here). */
    gpsInFile: import("convex/values").VBoolean<boolean | undefined, "optional">;
}, "required", "exposureTime" | "fNumber" | "focalLength" | "gps" | "gps.altitude" | "gps.lat" | "gps.lng" | "gpsInFile" | "gpsRemoved" | "iso" | "lens" | "make" | "model" | "orientation" | "takenAt">;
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
/**
 * A `PhotoFile` over `read`, which is asked for a window at a time instead of every few bytes, and
 * never again for the bytes at hand: reading on through a file asks for its bytes in order.
 */
export declare function photoFile(size: number, read: PhotoFile["read"]): PhotoFile;
/**
 * The photo metadata of an image; null when there is none. Parsing is defensive: a broken
 * directory gives fewer fields, never an error.
 */
export declare function readExif(file: PhotoFile): Promise<AssetExif | null>;
/**
 * The edits that remove the location from an image, in file order: the values and
 * entries of GPS directories become zeros (they then list nothing) and positions in XMP become
 * spaces, so the file keeps its length and the rest its bytes. Metadata a PNG keeps compressed or
 * hex-encoded in a text is blanked whole. Empty when there's no location; null when the file
 * couldn't be checked, because a metadata block is too large, broken or kept in a way that isn't
 * read here.
 */
export declare function removeGps(file: PhotoFile): Promise<FileEdit[] | null>;
