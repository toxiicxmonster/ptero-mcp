// Regenerate the fixture jars: node test/fixtures/make-fixtures.ts
// They are tiny, hand-built zips: one Bukkit/Paper plugin (plugin.yml) and one Fabric mod (fabric.mod.json).

import { writeFileSync } from 'node:fs';
import { crc32, deflateRawSync } from 'node:zlib';

/** Build a zip. Entries are stored, or deflated when `deflate` is true (to exercise both read paths). */
export function makeZip(files: Record<string, string>, deflate = false): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text, 'utf8');
    const data = deflate ? deflateRawSync(raw) : raw;
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(deflate ? 8 : 0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, cd, end]));
}

export const pluginJar = () =>
  makeZip({
    'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\n',
    'plugin.yml': 'name: ExamplePlugin\nversion: "1.2.3"\nmain: com.example.exampleplugin.ExamplePlugin\napi-version: "1.21"\n',
    'com/example/exampleplugin/ExamplePlugin.class': 'not a real class',
  });

export const fabricJar = () =>
  makeZip(
    {
      'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\n',
      'fabric.mod.json': JSON.stringify({
        schemaVersion: 1,
        id: 'examplemod',
        version: '0.4.0+1.21.1',
        name: 'Example Mod',
        environment: '*',
        entrypoints: { main: ['net.example.examplemod.ExampleMod'] },
        depends: { fabricloader: '>=0.16', minecraft: '1.21.1' },
      }),
    },
    true,
  );

if (import.meta.main) {
  const dir = new URL('.', import.meta.url);
  writeFileSync(new URL('example-plugin.jar', dir), pluginJar());
  writeFileSync(new URL('example-fabric-mod.jar', dir), fabricJar());
  console.log('wrote example-plugin.jar and example-fabric-mod.jar');
}
