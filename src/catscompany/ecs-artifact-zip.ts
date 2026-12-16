import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value >>> 0;
});

// A single UTF-8 STORE entry. Its local header always starts at offset zero;
// the central directory can already need ZIP64 while the payload fits ZIP32.
const ZIP32_SENTINEL = 0xffffffff;
export function ecsZipSize(name: string, size: number): number | undefined {
  if (!Number.isSafeInteger(size) || size < 0) return;
  const { local, footer } = zipRecords(name, size, 0);
  const total = local.length + size + footer.length;
  return Number.isSafeInteger(total) ? total : undefined;
}

function zipRecords(name: string, size: number, crc: number) {
  const filename = Buffer.from(name);
  const zip64 = size + 30 + filename.length >= ZIP32_SENTINEL;
  const version = zip64 ? 45 : 20;
  const extra = Buffer.alloc(zip64 ? 20 : 0);
  if (zip64) {
    extra.writeUInt16LE(1, 0); // ZIP64 extended information
    extra.writeUInt16LE(16, 2);
    extra.writeBigUInt64LE(BigInt(size), 4); // uncompressed
    extra.writeBigUInt64LE(BigInt(size), 12); // stored
  }
  const local = Buffer.alloc(30 + filename.length + extra.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(version, 4);
  local.writeUInt16LE(0x0800, 6); // UTF-8
  local.writeUInt16LE(0x0021, 12); // DOS date: 1980-01-01
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(zip64 ? ZIP32_SENTINEL : size, 18);
  local.writeUInt32LE(zip64 ? ZIP32_SENTINEL : size, 22);
  local.writeUInt16LE(filename.length, 26);
  local.writeUInt16LE(extra.length, 28);
  filename.copy(local, 30);
  extra.copy(local, 30 + filename.length);

  const central = Buffer.alloc(46 + filename.length + extra.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(version, 4);
  local.copy(central, 6, 4, 30); // shared fields from version needed through extra length
  filename.copy(central, 46);
  extra.copy(central, 46 + filename.length);

  const offset = local.length + size;
  const records = [central];
  if (zip64) {
    const record = Buffer.alloc(56);
    record.writeUInt32LE(0x06064b50, 0);
    record.writeBigUInt64LE(44n, 4);
    record.writeUInt16LE(version, 12);
    record.writeUInt16LE(version, 14);
    record.writeBigUInt64LE(1n, 24);
    record.writeBigUInt64LE(1n, 32);
    record.writeBigUInt64LE(BigInt(central.length), 40);
    record.writeBigUInt64LE(BigInt(offset), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(BigInt(offset + central.length), 8);
    locator.writeUInt32LE(1, 16);
    records.push(record, locator);
  }

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(zip64 ? ZIP32_SENTINEL : offset, 16);
  return { local, footer: Buffer.concat([...records, end]) };
}

export async function packEcsArtifact(
  dir: string, original: { name: string; size: number; sha256: string }, isCurrent: () => boolean,
) {
  if (ecsZipSize(original.name, original.size) === undefined) throw new RangeError('Invalid ZIP size');
  const source = join(dir, original.name);
  const name = Buffer.byteLength(original.name) <= 251 ? `${original.name}.zip` : 'artifact.zip';
  // STORE readers need the CRC in the local header. Only scan for it after a type rejection.
  let crc = 0xffffffff;
  for await (const chunk of createReadStream(source, { end: original.size })) {
    if (!isCurrent()) return;
    for (let i = 0; i < chunk.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ chunk[i]) & 0xff];
  }
  const { local, footer } = zipRecords(original.name, original.size, (crc ^ 0xffffffff) >>> 0);
  const file = await open(join(dir, name), 'wx', 0o600);
  try {
    const hash = createHash('sha256').update(local);
    const payload = createHash('sha256');
    await file.writeFile(local);
    for await (const chunk of createReadStream(source, { end: original.size })) {
      if (!isCurrent()) return;
      await file.writeFile(chunk);
      payload.update(chunk);
      hash.update(chunk);
    }
    if (payload.digest('hex') !== original.sha256) return;
    await file.writeFile(footer);
    return { name, size: local.length + original.size + footer.length, sha256: hash.update(footer).digest('hex') };
  } finally { await file.close(); }
}
