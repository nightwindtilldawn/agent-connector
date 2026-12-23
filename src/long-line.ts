// A line of a log too long to hold whole (src/engine.ts), read piece by piece. A JSON line that long is long because
// of a text in it: a reply, a tool's output, a picture. What says what the line is stands beside that text. So the
// record is copied as it stands, but for its long texts, each of which keeps only its beginning. What is held never
// grows with the line.

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const NEWLINE = 0x0a;

export class LongLine {
  private readonly out: Buffer;
  private readonly keep: number;
  private length = 0;
  /** The copy didn't fit, even with its long texts cut. */
  private over = false;
  private depth = 0;
  private closed = false;
  private inText = false;
  /** In an escape: how many of its characters are still to come, or -1 right after the backslash. */
  private escape = 0;
  private kept = 0;
  private cutting = false;

  /** `max`: the most bytes the copy may take. `keep`: how much of each text stays. */
  constructor(max: number, keep: number) {
    this.out = Buffer.allocUnsafe(max);
    this.keep = keep;
  }

  /** Takes the line's next bytes. Returns where the line ended in them, its newline included, or -1 if it goes on. */
  take(bytes: Buffer): number {
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      if (b === NEWLINE) return i + 1; // never inside a text: JSON writes that as \n
      if (this.inText) this.text(b);
      else if (b > 0x20) this.mark(b);
    }
    return -1;
  }

  /** Whether what was taken is one whole record, by its brackets and quotes. False for a line cut short. */
  get whole(): boolean {
    return this.closed && this.depth === 0 && !this.inText;
  }

  /** The record with its long texts cut, or undefined when even that is too long to hold. */
  get record(): string | undefined {
    return this.over ? undefined : this.out.toString("utf8", 0, this.length);
  }

  private text(b: number) {
    if (this.escape !== 0) {
      // The character after the backslash says which escape it is: \uXXXX has four more, any other is over with it.
      this.escape = this.escape > 0 ? this.escape - 1 : b === 0x75 ? 4 : 0;
    } else if (b === QUOTE) {
      this.inText = false;
      this.put(b);
      return;
    } else {
      // A text is cut only between characters: not inside an escape, nor inside a character of several bytes.
      if (this.kept >= this.keep && (b & 0xc0) !== 0x80) this.cutting = true;
      if (b === BACKSLASH) this.escape = -1;
    }
    if (this.cutting) return;
    this.kept++;
    this.put(b);
  }

  private mark(b: number) {
    if (b === QUOTE) {
      this.inText = true;
      this.cutting = false;
      this.kept = 0;
    } else if (b === 0x7b || b === 0x5b) this.depth++;
    else if (b === 0x7d || b === 0x5d) {
      this.depth--;
      if (this.depth === 0) this.closed = true;
    }
    this.put(b);
  }

  private put(b: number) {
    if (this.length < this.out.length) this.out[this.length++] = b;
    else this.over = true;
  }
}
