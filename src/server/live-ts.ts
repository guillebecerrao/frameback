/**
 * The continuity counters of one MPEG-TS segment. Every segment is composed on its own count (and may come from another
 * run), and Safari takes a counter that jumps at a segment boundary as lost data: it drops the frame it was still
 * reading, the last one of every segment. So each PID of each segment counts from 0 and ends on 15, whatever made it,
 * and any two segments follow each other. The packets missing to a multiple of 16 are added without touching the data.
 */
const PACKET = 188, SYNC = 0x47;

const pidOf = (p: Buffer) => ((p[1]! & 0x1f) << 8) | p[2]!;
const payloadAt = (p: Buffer) => (p[3]! & 0x20 ? 5 + p[4]! : 4);
const payload = (p: Buffer) => (p[3]! & 0x10 ? Math.max(0, PACKET - payloadAt(p)) : 0);
const startsPes = (p: Buffer) => (p[1]! & 0x40) !== 0 && payload(p) > 3 && p.readUIntBE(payloadAt(p), 3) === 1;

/** `p` with its last `n` payload bytes moved to `n` packets of one byte each; stuffing fills what is left. */
function split(p: Buffer, n: number): Buffer[] {
  const from = payloadAt(p), keep = PACKET - from - n;
  const packet = (field: Buffer, data: Buffer, unitStart: boolean) => {
    const size = PACKET - 4 - data.length; // of the adaptation field, its length byte included
    const out = Buffer.alloc(PACKET, 0xff);
    p.copy(out, 0, 0, 4);
    if (!unitStart) out[1] = out[1]! & ~0x40;
    out[3] = (out[3]! & 0xcf) | 0x30;
    out[4] = size - 1;
    if (size > 1) out[5] = 0;
    field.copy(out, 5);
    data.copy(out, PACKET - data.length);
    return out;
  };
  const own = p[3]! & 0x20 ? p.subarray(5, from) : Buffer.alloc(0);
  const pieces = [packet(own, p.subarray(from, from + keep), (p[1]! & 0x40) !== 0)];
  for (let i = from + keep; i < PACKET; i++) pieces.push(packet(Buffer.alloc(0), p.subarray(i, i + 1), false));
  return pieces;
}

/** The segment with every PID's counter running 0…15 a whole number of times; as it is when it is not MPEG-TS. */
export function evenCounters(ts: Buffer): Buffer {
  if (ts.length % PACKET !== 0) return ts;
  const packets: Buffer[] = [];
  const count = new Map<number, number>(), pes = new Set<number>();
  for (let at = 0; at < ts.length; at += PACKET) {
    const p = ts.subarray(at, at + PACKET);
    if (p[0] !== SYNC) return ts;
    packets.push(p);
    if (payload(p)) count.set(pidOf(p), (count.get(pidOf(p)) ?? 0) + 1);
    if (startsPes(p)) pes.add(pidOf(p));
  }
  for (const [pid, n] of count) {
    const missing = (16 - (n % 16)) % 16;
    if (!missing) continue;
    // a picture or sound stream is split (the last packet with enough data); a table (PAT, PMT, SDT) is just said again
    let i = packets.length - 1;
    while (i >= 0 && !(pidOf(packets[i]!) === pid && payload(packets[i]!) > (pes.has(pid) ? missing : 0))) i--;
    if (i < 0) continue;
    const p = packets[i]!;
    packets.splice(i, 1, ...(pes.has(pid) ? split(p, missing) : Array.from({ length: missing + 1 }, () => p)));
  }
  const last = new Map<number, number>();
  return Buffer.concat(packets.map((p) => {
    const out = Buffer.from(p), pid = pidOf(p);
    const cc = payload(p) ? ((last.get(pid) ?? -1) + 1) & 15 : (last.get(pid) ?? 15);
    last.set(pid, cc);
    out[3] = (out[3]! & 0xf0) | cc;
    return out;
  }));
}
