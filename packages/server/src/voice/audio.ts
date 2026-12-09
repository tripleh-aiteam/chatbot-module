/**
 * Audio inspection for transcription uploads (2.9). The container is identified from the bytes themselves (never from
 * a file name or the Content-Type alone), the codec is read from the container's own headers, and the duration is
 * measured when the container allows it:
 *
 *   WebM (Matroska)  EBML header, CodecID A_OPUS / A_VORBIS. Duration: the Info Duration element, or the last
 *                    block's time (MediaRecorder writes no Duration, so blocks are walked).
 *   Ogg              "OggS" pages, OpusHead or Vorbis identification header. Duration: last page's granule position.
 *   MP4 / M4A        ftyp box; sample entry mp4a or Opus. Duration: mvhd, mehd, or the sum of fragment sample
 *                    durations (fragmented MP4 from MediaRecorder).
 *   WAV              RIFF/WAVE with PCM or float samples. Duration: data size / byte rate.
 *
 * Anything else, and any container that carries video, is refused. A duration that cannot be measured is reported as
 * null (the caller then relies on the byte limit and says the duration was not verified).
 */

export type AudioContainer = "webm" | "ogg" | "mp4" | "wav";

export interface AudioInfo {
  container: AudioContainer;
  codec: string;
  /** Measured duration in milliseconds, or null when the container does not allow measuring it. */
  durationMs: number | null;
}

export class AudioError extends Error {
  constructor(
    readonly code: "unsupported_audio" | "malformed_audio",
    message: string,
  ) {
    super(message);
  }
}

const unsupported = (m: string) => new AudioError("unsupported_audio", m);
const malformed = (m: string) => new AudioError("malformed_audio", m);

/** The container a Content-Type names ("audio/webm;codecs=opus" -> webm), or null for anything else. */
export function containerOfType(contentType: string | undefined): AudioContainer | null {
  const t = (contentType ?? "").split(";")[0].trim().toLowerCase();
  if (t === "audio/webm" || t === "video/webm") return "webm";
  if (t === "audio/ogg" || t === "audio/opus" || t === "application/ogg") return "ogg";
  if (t === "audio/mp4" || t === "audio/m4a" || t === "audio/x-m4a" || t === "audio/aac" || t === "video/mp4") return "mp4";
  if (t === "audio/wav" || t === "audio/wave" || t === "audio/x-wav" || t === "audio/vnd.wave") return "wav";
  return null;
}

export function sniffContainer(b: Uint8Array): AudioContainer | null {
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "webm";
  if (ascii(b, 0, 4) === "OggS") return "ogg";
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WAVE") return "wav";
  if (b.length >= 12 && ascii(b, 4, 4) === "ftyp") return "mp4";
  return null;
}

/** Inspect an upload. Throws AudioError for anything that is not a supported, well-formed audio container. */
export function inspectAudio(b: Uint8Array): AudioInfo {
  if (b.length < 12) throw malformed("The recording is empty or too short to read.");
  const container = sniffContainer(b);
  switch (container) {
    case "wav":
      return wav(b);
    case "ogg":
      return ogg(b);
    case "webm":
      return webm(b);
    case "mp4":
      return mp4(b);
    default:
      throw unsupported("This is not a supported audio format (WebM, Ogg, MP4/M4A or WAV).");
  }
}

// ---------------------------------------------------------------------------------------------------------- helpers
function ascii(b: Uint8Array, at: number, n: number): string {
  if (at + n > b.length) return "";
  let s = "";
  for (let i = at; i < at + n; i++) s += String.fromCharCode(b[i]);
  return s;
}
const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

// ------------------------------------------------------------------------------------------------------------- WAV
function wav(b: Uint8Array): AudioInfo {
  const v = view(b);
  let at = 12;
  let byteRate = 0;
  let format = -1;
  let dataBytes = -1;
  while (at + 8 <= b.length) {
    const id = ascii(b, at, 4);
    const size = v.getUint32(at + 4, true);
    const body = at + 8;
    if (id === "fmt ") {
      if (size < 16 || body + 16 > b.length) throw malformed("The WAV format header is incomplete.");
      format = v.getUint16(body, true);
      const channels = v.getUint16(body + 2, true);
      byteRate = v.getUint32(body + 8, true);
      if (channels < 1 || channels > 2) throw unsupported("Only mono or stereo WAV is accepted.");
    } else if (id === "data") {
      // a streamed WAV may give 0 or 0xFFFFFFFF; then the bytes present are the data
      dataBytes = size === 0 || size === 0xffffffff || body + size > b.length ? b.length - body : size;
      break;
    }
    at = body + size + (size % 2);
  }
  if (format === -1 || dataBytes < 0) throw malformed("The WAV file has no format or data section.");
  if (format !== 1 && format !== 3 && format !== 0xfffe) throw unsupported("Only PCM or floating-point WAV is accepted.");
  if (!byteRate) throw malformed("The WAV byte rate is zero.");
  return { container: "wav", codec: format === 3 ? "pcm-float" : "pcm", durationMs: Math.round((dataBytes / byteRate) * 1000) };
}

// ------------------------------------------------------------------------------------------------------------- Ogg
function ogg(b: Uint8Array): AudioInfo {
  const v = view(b);
  // first page: header, segment table, then the codec identification packet
  if (b.length < 27 || b[4] !== 0) throw malformed("The Ogg stream header is not valid.");
  const segs = b[26];
  const body = 27 + segs;
  if (body + 8 > b.length) throw malformed("The Ogg stream is cut short.");
  let codec: string;
  let rate: number;
  let preSkip = 0;
  if (ascii(b, body, 8) === "OpusHead") {
    codec = "opus";
    rate = 48_000; // Opus granule positions always count 48 kHz samples
    preSkip = v.getUint16(body + 10, true);
  } else if (b[body] === 1 && ascii(b, body + 1, 6) === "vorbis") {
    codec = "vorbis";
    rate = v.getUint32(body + 12, true);
  } else {
    throw unsupported("Only Opus or Vorbis audio is accepted in Ogg.");
  }
  // the last page's granule position is the stream's length in samples
  let granule = -1;
  for (let at = b.length - 27; at >= 0; at--) {
    if (b[at] === 0x4f && ascii(b, at, 4) === "OggS") {
      const g = v.getBigInt64(at + 6, true);
      if (g >= 0n) {
        granule = Number(g);
        break;
      }
    }
  }
  return { container: "ogg", codec, durationMs: granule > 0 && rate ? Math.max(0, Math.round(((granule - preSkip) / rate) * 1000)) : null };
}

// ------------------------------------------------------------------------------------------------------------ WebM
const EBML_MASTERS = new Set([0x18538067 /* Segment */, 0x1f43b675 /* Cluster */, 0x1654ae6b /* Tracks */, 0xae /* TrackEntry */, 0x1549a966 /* Info */, 0xa0 /* BlockGroup */]);

/** An EBML variable-length integer at `at`: its length, and its value with (`raw`) or without the length marker. */
function vint(b: Uint8Array, at: number, raw: boolean): { len: number; value: number; unknown: boolean } | null {
  if (at >= b.length) return null;
  const first = b[at];
  let len = 1;
  while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
  if (len > 8 || at + len > b.length) return null;
  let value = raw ? first : first & (0xff >> len);
  let allOnes = value === (0xff >> len);
  for (let i = 1; i < len; i++) {
    value = value * 256 + b[at + i];
    if (b[at + i] !== 0xff) allOnes = false;
  }
  return { len, value, unknown: !raw && allOnes };
}

function webm(b: Uint8Array): AudioInfo {
  const v = view(b);
  let scale = 1_000_000; // TimecodeScale, nanoseconds per tick
  let declared: number | null = null;
  let clusterTime = 0;
  let lastBlock = -1;
  const codecs: string[] = [];
  let at = 0;
  let sawSegment = false;
  while (at < b.length) {
    const id = vint(b, at, true);
    if (!id) break;
    const size = vint(b, at + id.len, false);
    if (!size) break;
    const body = at + id.len + size.len;
    if (id.value === 0x18538067) sawSegment = true;
    if (EBML_MASTERS.has(id.value)) {
      at = body; // walk into masters (their size may be unknown in a live recording)
      continue;
    }
    if (size.unknown) throw malformed("The WebM recording has an element of unknown size.");
    const end = body + size.value;
    const fits = end <= b.length;
    switch (id.value) {
      case 0x86: // CodecID
        if (fits) codecs.push(ascii(b, body, size.value).replace(/\0+$/, ""));
        break;
      case 0x2ad7b1: // TimecodeScale
        if (fits) scale = uint(b, body, size.value);
        break;
      case 0x4489: // Duration (float, in ticks)
        if (fits) declared = size.value === 4 ? v.getFloat32(body) : size.value === 8 ? v.getFloat64(body) : null;
        break;
      case 0xe7: // Cluster Timecode
        if (fits) clusterTime = uint(b, body, size.value);
        break;
      case 0xa3: // SimpleBlock
      case 0xa1: {
        // Block: track number (vint), then a signed 16-bit time relative to the cluster
        const track = vint(b, body, false);
        if (track && body + track.len + 2 <= b.length) lastBlock = Math.max(lastBlock, clusterTime + v.getInt16(body + track.len));
        break;
      }
    }
    if (!fits) break; // the last element was cut off (a recording stopped mid-write): use what was read
    at = end;
  }
  if (!sawSegment) throw malformed("The WebM recording has no segment.");
  if (codecs.some((c) => c.startsWith("V_"))) throw unsupported("Recordings with video are not accepted.");
  const codec = codecs.find((c) => c === "A_OPUS" || c === "A_VORBIS");
  if (!codec) throw unsupported(codecs.length ? `Unsupported audio codec in WebM (${codecs.join(", ").slice(0, 40)}).` : "The WebM recording has no audio track.");
  const ticks = declared !== null && declared > 0 ? declared : lastBlock >= 0 ? lastBlock : null;
  return { container: "webm", codec: codec === "A_OPUS" ? "opus" : "vorbis", durationMs: ticks === null ? null : Math.round((ticks * scale) / 1_000_000) };
}

function uint(b: Uint8Array, at: number, n: number): number {
  let x = 0;
  for (let i = 0; i < n; i++) x = x * 256 + b[at + i];
  return x;
}

// ------------------------------------------------------------------------------------------------------------- MP4
const MP4_CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "mvex", "moof", "traf", "edts", "dinf"]);

interface Mp4State {
  movieScale: number;
  movieDuration: number;
  fragmentDuration: number;
  mediaScale: number;
  trexDefault: number;
  sampleSum: number;
  entries: string[];
  tfhdDefault: number;
}

function mp4(b: Uint8Array): AudioInfo {
  const st: Mp4State = { movieScale: 0, movieDuration: 0, fragmentDuration: 0, mediaScale: 0, trexDefault: 0, sampleSum: 0, entries: [], tfhdDefault: 0 };
  walkMp4(b, 0, b.length, st, 0);
  if (!st.entries.length) throw malformed("The MP4 recording has no sample description.");
  if (st.entries.some((e) => /^(avc1|avc3|hvc1|hev1|vp08|vp09|av01|mp4v)$/.test(e))) throw unsupported("Recordings with video are not accepted.");
  const codec = st.entries.find((e) => e === "mp4a" || e === "Opus");
  if (!codec) throw unsupported(`Unsupported audio codec in MP4 (${st.entries.join(", ").slice(0, 40)}).`);
  let ms: number | null = null;
  if (st.movieDuration > 0 && st.movieScale) ms = (st.movieDuration / st.movieScale) * 1000;
  else if (st.fragmentDuration > 0 && st.movieScale) ms = (st.fragmentDuration / st.movieScale) * 1000;
  else if (st.sampleSum > 0 && st.mediaScale) ms = (st.sampleSum / st.mediaScale) * 1000;
  return { container: "mp4", codec: codec === "mp4a" ? "aac" : "opus", durationMs: ms === null ? null : Math.round(ms) };
}

function walkMp4(b: Uint8Array, start: number, stop: number, st: Mp4State, depth: number): void {
  if (depth > 12) throw malformed("The MP4 recording nests too deeply.");
  const v = view(b);
  let at = start;
  while (at + 8 <= stop) {
    let size = v.getUint32(at);
    const type = ascii(b, at + 4, 4);
    let head = 8;
    if (size === 1) {
      if (at + 16 > stop) break;
      size = Number(v.getBigUint64(at + 8));
      head = 16;
    } else if (size === 0) size = stop - at;
    if (size < head) throw malformed("The MP4 recording has an invalid box.");
    const end = Math.min(at + size, stop); // a recording cut short: read what is there
    const body = at + head;
    if (MP4_CONTAINERS.has(type)) walkMp4(b, body, end, st, depth + 1);
    else if (type === "mvhd" && body + 32 <= end) {
      const ver = b[body];
      st.movieScale = v.getUint32(body + (ver === 1 ? 20 : 12));
      st.movieDuration = ver === 1 ? Number(v.getBigUint64(body + 24)) : v.getUint32(body + 16);
    } else if (type === "mdhd" && body + 32 <= end) {
      const ver = b[body];
      st.mediaScale = v.getUint32(body + (ver === 1 ? 20 : 12));
    } else if (type === "mehd" && body + 8 <= end) {
      st.fragmentDuration = b[body] === 1 ? Number(v.getBigUint64(body + 4)) : v.getUint32(body + 4);
    } else if (type === "trex" && body + 24 <= end) {
      st.trexDefault = v.getUint32(body + 16);
    } else if (type === "tfhd" && body + 8 <= end) {
      const flags = v.getUint32(body) & 0xffffff;
      let p = body + 8; // version/flags, track id
      if (flags & 0x01) p += 8; // base data offset
      if (flags & 0x02) p += 4; // sample description index
      st.tfhdDefault = flags & 0x08 && p + 4 <= end ? v.getUint32(p) : 0;
    } else if (type === "trun" && body + 8 <= end) {
      const flags = v.getUint32(body) & 0xffffff;
      const count = v.getUint32(body + 4);
      let p = body + 8;
      if (flags & 0x01) p += 4; // data offset
      if (flags & 0x04) p += 4; // first sample flags
      const per = (flags & 0x100 ? 4 : 0) + (flags & 0x200 ? 4 : 0) + (flags & 0x400 ? 4 : 0) + (flags & 0x800 ? 4 : 0);
      if (flags & 0x100) {
        for (let i = 0; i < count && p + 4 <= end; i++, p += per) st.sampleSum += v.getUint32(p);
      } else {
        st.sampleSum += count * (st.tfhdDefault || st.trexDefault);
      }
    } else if (type === "stsd" && body + 8 <= end) {
      const n = v.getUint32(body + 4);
      let p = body + 8;
      for (let i = 0; i < n && p + 8 <= end; i++) {
        const s = v.getUint32(p);
        st.entries.push(ascii(b, p + 4, 4));
        if (s < 8) break;
        p += s;
      }
    }
    at = at + size;
  }
}
