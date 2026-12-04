/**
 * Photos sent from the art widget in parts, as Homey's web API refuses a request body over about 1 MB
 * (measured on a Homey Pro: 1000 KB arrives, 1024 KB answers "Payload Too Large"). The parts arrive in any
 * order; the whole photo is checked before it reaches the TV.
 */

const MAX_PARTS = 64;
const MAX_PART = 768 * 1024;
const LIFETIME = 5 * 60_000;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

interface Part {
  readonly upload: unknown;
  readonly index: unknown;
  readonly count: unknown;
  readonly data: unknown;
}

/**
 * Puts each photo sent in parts back together; an upload left unfinished is forgotten after a
 * while.
 */
export class Uploads {
  private readonly pending = new Map<string, { at: number; parts: (Buffer | undefined)[] }>();
  private readonly now: () => number;
  private readonly limit: number;

  /** The `limit` is the largest photo, in bytes, that is put together. */
  constructor(now: () => number, limit = 25 * 1024 * 1024) {
    this.now = now;
    this.limit = limit;
  }

  /** Adds one part; returns the whole photo once every part is in, and null until then. */
  add({ upload, index, count, data }: Part): Buffer | null {
    if (typeof upload !== 'string' || !/^[0-9a-f]{16,64}$/.test(upload))
      throw new Error('Unknown upload.');
    if (!Number.isInteger(count) || (count as number) < 1 || (count as number) > MAX_PARTS)
      throw new Error('Too many parts.');
    if (!Number.isInteger(index) || (index as number) < 0 || (index as number) >= (count as number))
      throw new Error('No such part.');
    if (typeof data !== 'string' || data.length > MAX_PART || !BASE64.test(data))
      throw new Error('A part must be base64.');

    for (const [key, entry] of this.pending)
      if (this.now() - entry.at > LIFETIME) this.pending.delete(key);
    const entry = this.pending.get(upload) ?? {
      at: this.now(),
      parts: Array.from<Buffer | undefined>({ length: count as number }),
    };
    if (entry.parts.length !== count) throw new Error('The parts disagree on their count.');
    entry.parts[index as number] = Buffer.from(data, 'base64');
    this.pending.set(upload, entry);

    const size = entry.parts.reduce((total, part) => total + (part?.length ?? 0), 0);
    if (size > this.limit) {
      this.pending.delete(upload);
      throw new Error('The photo is too large.');
    }
    if (entry.parts.some((part) => part === undefined)) return null;
    this.pending.delete(upload);
    const photo = Buffer.concat(entry.parts as Buffer[]);
    if (photo[0] !== 0xff || photo[1] !== 0xd8 || photo[2] !== 0xff)
      throw new Error('The photo must be a JPEG.');
    return photo;
  }
}
