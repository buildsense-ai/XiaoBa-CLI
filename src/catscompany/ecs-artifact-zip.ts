import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value >>> 0;
});

// One UTF-8 STORE entry. 0xffffffff marks a ZIP64 offset, not a ZIP32 value.
export function ecsZipSize(name: string, size: number): number | undefined {
  const bytes = Buffer.byteLength(name);
  const centralOffset = 30 + bytes + size;
  return centralOffset < 0xffffffff ? centralOffset + 46 + bytes + 22 : undefined;
}

function zipRecords(name: string, size: number, crc: number) {
  const filename = Buffer.from(name);
  const local = Buffer.alloc(30 + filename.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6); // UTF-8
  local.writeUInt16LE(0x0021, 12); // DOS date: 1980-01-01
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(size, 18);
  local.writeUInt32LE(size, 22);
  local.writeUInt16LE(filename.length, 26);
  filename.copy(local, 30);

  const central = Buffer.alloc(46 + filename.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  local.copy(central, 6, 4, 30); // shared fields from version needed through extra length
  filename.copy(central, 46);

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(local.length + size, 16);
  return { local, footer: Buffer.concat([central, end]) };
}

export async function packEcsArtifact(
  dir: string, original: { name: string; size: number; sha256: string }, isCurrent: () => boolean,
) {
  if (ecsZipSize(original.name, original.size) === undefined) throw new RangeError('ZIP64 required');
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
