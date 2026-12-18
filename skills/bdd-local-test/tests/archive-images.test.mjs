import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import fsPromises, { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { optimizeImages } from '../scripts/lib/archive-images.mjs';
import { deduplicate, fileEntry, hashBytes } from '../scripts/lib/archive-pack.mjs';
import { parseMaskLedger } from '../scripts/lib/mask-ledger.mjs';

const helper = fileURLToPath(new URL('../scripts/lib/bdd_webp.py', import.meta.url));

async function temp(t) {
  const dir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'bdd-test-images-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

test('archive batches conversions, reuses validated images by content and format, and retains failed originals', async t => {
  const dir = await temp(t);
  const worker = path.join(dir, 'worker.cjs');
  const log = path.join(dir, 'worker.log');
  await writeFile(worker, [
    "const fs = require('node:fs');",
    "const log = process.argv[2];",
    "fs.appendFileSync(log, 'start\\n');",
    "console.log(JSON.stringify({ok:true}));",
    "require('node:readline').createInterface({input:process.stdin}).on('line', line => {",
    "  const {source, destination} = JSON.parse(line);",
    "  const input = fs.readFileSync(source);",
    "  const type = input.toString().trim();",
    "  fs.appendFileSync(log, type + require('node:path').extname(source) + '\\n');",
    "  if (type === 'error' || source.endsWith('.jpg')) return console.log(JSON.stringify({error:'invalid image'}));",
    "  if (type === 'directory') fs.mkdirSync(destination);",
    "  else fs.writeFileSync(destination, type === 'equal' ? input : type === 'larger' ? Buffer.alloc(input.length + 1) : Buffer.from([1,2]));",
    "  console.log(JSON.stringify({identical:type !== 'different'}));",
    "});",
  ].join('\n'));
  const previous = process.env.BDD_WEBP_ENCODER;
  process.env.BDD_WEBP_ENCODER = 'pillow';
  const nativeSpawn = childProcess.spawn;
  const probe = t.mock.method(childProcess, 'spawnSync', () => assert.fail('unexpected separate Pillow probe'));
  const spawn = t.mock.method(childProcess, 'spawn', (_command, args, opts) => {
    assert.deepEqual(args, [helper, 'batch', '--check']);
    return nativeSpawn(process.execPath, [worker, log], opts);
  });
  const readStream = t.mock.method(fs, 'createReadStream');
  const stat = t.mock.method(fsPromises, 'lstat');
  syncBuiltinESMExports();
  try {
    const entries = [];
    const inputFiles = [
      ['alias.png', 'valid'], ['b.jpg', 'valid'], ['c.png', 'error'], ['d.png', 'larger'],
      ['equal.png', 'equal'], ['e.png', 'different'], ['other.png', 'valid'], ['taken.png', 'ignored'], ['taken.webp', 'existing'],
    ];
    for (const [name, value] of inputFiles) {
      const source = path.join(dir, name);
      await writeFile(source, value);
      entries.push(await fileEntry('evidence/' + name, source, { note: name }));
    }
    readStream.mock.resetCalls();
    stat.mock.resetCalls();
    const ledger = parseMaskLedger('{}'), warnings = [];
    function linkCases(name, extension) {
      return [
        '[image](evidence/' + name + extension + '?download=1#sample)',
        '<img src="./evidence/' + name + extension + '">',
        '[nested](../evidence/' + name + extension + ')',
        '[metadata](evidence/' + name + '.png.meta.txt)',
        '[other](https://example.invalid/evidence/' + name + '.png)',
        '[sibling](other/evidence/' + name + '.png)',
        '[basename](' + name + '.png)',
        '[longer](<evidence/' + name + '.png file.txt>)',
      ].join('\n');
    }
    entries.push(textEntry('inspection.markdown', linkCases('alias', '.png')));
    const { webp, rewrittenLinks: smallRewrites } = await optimizeImages(entries, ledger, 'auto', dir, warnings, { workers: 1 });
    assert.equal(entries.at(-1).data.toString(), linkCases('alias', '.webp'));
    assert.equal(smallRewrites['inspection.markdown'], 3);
    assert.equal(spawn.mock.callCount(), 1);
    assert.equal(webp.encoder, 'pillow');
    assert.equal(webp.converted, 2);
    assert.deepEqual(webp.skipped.map(({ reason }) => reason),
      ['encoder-failed', 'encoder-failed', 'not-smaller', 'not-smaller', 'not-identical', 'name-conflict']);
    assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), [
      'start', 'valid.png', 'valid.jpg', 'error.png', 'larger.png', 'equal.png', 'different.png',
    ]);
    const webpPaths = spy => spy.mock.calls.map(call => call.arguments[0]).filter(file => file.endsWith('.webp'));
    assert.deepEqual(webpPaths(readStream), [entries[0].path]);
    const inspected = webpPaths(stat);
    assert.equal(inspected.length, 3);
    assert.equal(new Set(inspected).size, 3);
    const serialNames = entries.slice(0, inputFiles.length).map(e => e.name);
    const plan = deduplicate(entries);
    assert.equal(plan.aliases['evidence/other.webp'], 'evidence/alias.webp');
    const first = plan.files['evidence/alias.webp'];
    assert.equal(first.note, 'alias.png');
    assert.equal(first.size, 2);
    assert.equal(first.sha256, hashBytes(Buffer.from([1, 2])));
    assert.equal(first.originalName, 'evidence/alias.png');
    assert.equal(first.originalSha256, hashBytes(Buffer.from('valid')));
    const parallel = [];
    for (const [name] of inputFiles) parallel.push(await fileEntry('evidence/' + name, path.join(dir, name)));
    const stats = {};
    const concurrent = await optimizeImages(parallel, parseMaskLedger('{}'), 'auto', dir, [], { workers: 3, stats });
    assert.equal(stats.workers, 3);
    assert.deepEqual(concurrent.webp, webp);
    assert.deepEqual(parallel.map(e => e.name), serialNames);
    for (const [name, value] of inputFiles) assert.equal(await readFile(path.join(dir, name), 'utf8'), value);

    const common = await fileEntry('evidence/view-0.png', path.join(dir, 'alias.png'));
    const many = Array.from({ length: 12 }, (_, i) => ({ ...common, name: 'evidence/view-' + i + '.png' }));
    const markdown = many.map(e => e.name).join(' ') + ' evidence/view-0.png#sample EVIDENCE/view-1.png evidence/other.png';
    const refs = ['evidence/view-0.png#sample', './evidence/view-2.png', 'x/../evidence/view-3.png', 'evidence\\view-4.png', 'report.md'];
    function textEntry(name, text) {
      const data = Buffer.from(text);
      return { name, data, sha256: hashBytes(data), size: data.length };
    }
    many.push(textEntry('REPORT.md', markdown), textEntry('coordination/attempt-1/result.json',
      JSON.stringify({ contractVersion: 1, scenarios: [{ evidence: refs }] })));
    const normalize = t.mock.method(path.posix, 'normalize');
    const resultText = JSON.stringify({ contractVersion: 1, scenarios: [], engineeringChecks: [
      { id: 'thumbnail', evidence: ['evidence/view-1.png#inspection', 'REPORT.md#thumbnail'] },
    ] });
    many.push(textEntry('result.json', resultText), textEntry('checks.markdown', linkCases('view-0', '.png')),
      textEntry('fixtures/result.json', resultText));
    const mixed = 'Mixed: evidence/view-1.png <evidence/訂 單.png> evidence/%E8%A8%82%20%E5%96%AE.png';
    many.push({ ...common, name: 'evidence/訂 單.png' }, textEntry('mixed.md', mixed));
    const literalScans = t.mock.method(String.prototype, 'replaceAll');
    const { rewrittenLinks } = await optimizeImages(many, ledger, 'auto', dir, []);
    assert.equal(literalScans.mock.calls.filter(call => String(call.this).startsWith('Mixed:')).length, 0);
    literalScans.mock.restore();
    const contents = new Map(many.filter(e => e.data).map(e => [e.name, e.data.toString()]));
    assert.equal(contents.get('mixed.md'), mixed.replaceAll('.png', '.webp'));
    assert.deepEqual(contents.get('REPORT.md'), markdown.replace(/evidence\/view-\d+\.png/g, s => s.replace('.png', '.webp')));
    assert.deepEqual(JSON.parse(contents.get('coordination/attempt-1/result.json')).scenarios[0].evidence,
      ['evidence/view-0.webp#sample', 'evidence/view-2.webp', 'evidence/view-3.webp', 'evidence/view-4.webp', 'report.md']);
    assert.deepEqual(JSON.parse(contents.get('result.json')).engineeringChecks[0].evidence,
      ['evidence/view-1.webp#inspection', 'REPORT.md#thumbnail']);
    assert.equal(contents.get('checks.markdown'), linkCases('view-0', '.webp'));
    assert.equal(contents.get('fixtures/result.json'), resultText);
    assert.equal(rewrittenLinks['REPORT.md'], 13);
    assert.equal(rewrittenLinks['coordination/attempt-1/result.json'], 4);
    assert.equal(rewrittenLinks['result.json'], 1);
    assert.equal(rewrittenLinks['checks.markdown'], 3);
    assert.ok(!normalize.mock.calls.some(({ arguments: [ref] }) => ref === 'evidence/view-0.png'));
    normalize.mock.restore();
    const stem = '訂 單';
    const encoded = encodeURIComponent(stem);
    const complexLinks = ext => '[raw](<evidence/' + stem + ext + '>) [encoded](evidence/' + encoded + ext +
      '#view) [other](evidence/' + encoded + '.png.meta.txt)';
    const complex = [{ ...common, name: 'evidence/' + stem + '.png' }, textEntry('links.md', complexLinks('.png'))];
    const revised = await optimizeImages(complex, ledger, 'auto', dir, []);
    assert.equal(complex[1].data.toString(), complexLinks('.webp'));
    assert.equal(revised.rewrittenLinks['links.md'], 2);
    const largeSet = Array.from({ length: 64 }, (_, i) => ({ ...common, name: 'evidence/訂單 ' + i + '.png' }));
    const short = largeSet[0].name, longer = short + ' 中文.png';
    largeSet.push({ ...common, name: longer });
    const document = '核對 ' + longer + ' 完成，另見 <' + short + '>。';
    const plainResult = JSON.stringify({ contractVersion: 1, scenarios: [{ evidence: ['REPORT.md#觀察'] }] });
    const escapedResultText = String.raw`{"contractVersion":1,"scenarios":[{"evidence":["\u0065vidence/訂單 0.png"]}]}`;
    largeSet.push(textEntry('many.md', document), textEntry('result.json', plainResult),
      textEntry('coordination/attempt-2/result.json', escapedResultText));
    const parse = t.mock.method(JSON, 'parse');
    let revisedSet;
    try {
      revisedSet = await optimizeImages(largeSet, ledger, 'auto', dir, [], { privateInputs: true });
      assert.ok(!parse.mock.calls.some(call => call.arguments[0] === plainResult));
      assert.ok(parse.mock.calls.some(call => call.arguments[0] === escapedResultText));
    } finally { parse.mock.restore(); }
    assert.equal(largeSet.at(-3).data.toString(), '核對 ' + short + ' 中文.webp 完成，另見 <evidence/訂單 0.webp>。');
    assert.equal(revisedSet.rewrittenLinks['many.md'], 2);
    assert.deepEqual(JSON.parse(largeSet.at(-1).data).scenarios[0].evidence, ['evidence/訂單 0.webp']);
    for (const [marker, count, reverse] of [['#', 2, false], ['#', 9, true], ['?', 9, false]]) {
      const stem = 'evidence/a.png', special = stem + marker + 'detail.png';
      const names = [stem, special, ...Array.from({ length: count - 2 }, (_, i) => 'evidence/p' + i + '.png')];
      if (reverse) names.reverse();
      const images = names.map(name => ({ ...common, name }));
      const encoded = stem + encodeURIComponent(marker) + 'detail.png';
      const document = (plain, full) => '[anchor](' + plain + marker + 'detail.png) [file](<' + full + '?next=evidence/a.png>)';
      images.push(textEntry('links.md', document(stem, encoded)));
      const result = await optimizeImages(images, ledger, 'auto', dir, []);
      const saved = images.find(image => image.extra?.originalName === special).name;
      assert.equal(images.at(-1).data.toString(), document('evidence/a.webp', saved.replace(marker, encodeURIComponent(marker))));
      assert.equal(result.rewrittenLinks['links.md'], 2);
    }
    const escaped = ['evidence/hash#.png', 'evidence/hash%23.png'].map(name => ({ ...common, name }));
    escaped.push(textEntry('escaped.md', '[hash](evidence/hash%23.png) [percent](evidence/hash%2523.png)'));
    const escapedResult = await optimizeImages(escaped, ledger, 'auto', dir, []);
    assert.equal(escaped.at(-1).data.toString(), '[hash](evidence/hash%23.webp) [percent](evidence/hash%2523.webp)');
    assert.equal(escapedResult.rewrittenLinks['escaped.md'], 2);
    const payload = path.join(dir, 'report-payload');
    await writeFile(payload, JSON.stringify({ contractVersion: 1, scenarios: [{ evidence: [common.name] }] }));
    const report = await fileEntry('a.md', payload);
    const aliases = [common, report, { ...report, name: 'b.md' }, { ...report, name: 'result.json' }];
    const reads = t.mock.method(fsPromises, 'readFile');
    syncBuiltinESMExports();
    try {
      const result = await optimizeImages(aliases, ledger, 'auto', dir, [], { privateInputs: true });
      assert.equal(reads.mock.calls.filter(call => call.arguments[0] === payload).length, 2);
      assert.equal(aliases[1].data, aliases[2].data);
      assert.deepEqual({ ...result.rewrittenLinks }, { 'a.md': 1, 'b.md': 1, 'result.json': 1 });
      assert.deepEqual(JSON.parse(aliases[3].data).scenarios[0].evidence, ['evidence/view-0.webp']);
    } finally { reads.mock.restore(); syncBuiltinESMExports(); }
    const stalePath = path.join(dir, 'stale-alias.png');
    await writeFile(stalePath, 'valid');
    const stale = await fileEntry('evidence/stale-alias.png', stalePath);
    await writeFile(stalePath, 'edited after inventory');
    await assert.rejects(optimizeImages([common, stale], ledger, 'auto', dir, []), /來源已變動：evidence\/stale-alias\.png/);
    const invalidSource = path.join(dir, 'bad.png');
    await writeFile(invalidSource, 'directory');
    const invalid = await fileEntry('evidence/bad.png', invalidSource);
    await assert.rejects(optimizeImages([invalid], ledger, 'auto', dir, []), /來源不是一般檔案/);
    await writeFile(invalidSource, 'changed');
    await assert.rejects(optimizeImages([{ ...invalid, size: 16 * 1024 ** 2 }], ledger, 'auto', dir, []), /來源已變動/);
    // A source shrinking since inventory must still fail the hash check during the large-file read.
    assert.equal(readStream.mock.calls.at(-1).arguments[1].highWaterMark, 1024 ** 2);
  } finally {
    spawn.mock.restore();
    probe.mock.restore();
    readStream.mock.restore();
    stat.mock.restore();
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.BDD_WEBP_ENCODER;
    else process.env.BDD_WEBP_ENCODER = previous;
  }
});

test('occupied WebP files and directories keep originals without starting an automatic encoder', async t => {
  const spawn = t.mock.method(childProcess, 'spawn', () => assert.fail('No image can be converted'));
  syncBuiltinESMExports();
  try {
    const entries = ['evidence/a.png', 'evidence/b.jpg', 'evidence/A.WebP', 'evidence/B.webp/sub.webp/notes.md']
      .map(name => ({ name, sha256: name, size: 1 }));
    const { webp } = await optimizeImages(entries, {}, 'auto', () => assert.fail('No staging needed'), []);
    assert.equal(webp.encoder, null);
    assert.deepEqual(webp.skipped, entries.slice(0, 2).map(({ name: file }) => ({ file, reason: 'name-conflict' })));
    assert.equal(deduplicate(entries).stored.length, 4);
  } finally {
    spawn.mock.restore();
    syncBuiltinESMExports();
  }
});

test('unavailable interpreters keep the original in auto mode and required mode tries the py launcher', async t => {
  const dir = await temp(t);
  const source = path.join(dir, 'capture.png');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAI0lEQVR4nGOs1nVmIAUwkaSaYVQDcYCJSHVwMKqBGEByKAEAAk8BC72JhXYAAAAASUVORK5CYII=', 'base64');
  await writeFile(source, png);
  const entries = [await fileEntry('evidence/capture.png', source)];
  const previous = process.env.BDD_WEBP_ENCODER;
  process.env.BDD_WEBP_ENCODER = 'auto';
  const nativeSpawn = childProcess.spawn;
  let pySupportsWebp = false;
  const spawn = t.mock.method(childProcess, 'spawn', (command, args, options) => {
    if (command === 'python') return nativeSpawn(path.join(dir, 'missing-python'), [], options);
    const ok = command === 'py' && pySupportsWebp;
    if (command === 'py') assert.deepEqual(args, ['-3', helper, 'batch', '--check']);
    return nativeSpawn(process.execPath, ['-e', `console.log('{"ok":${ok}}'); process.stdin.resume()`], options);
  });
  syncBuiltinESMExports();
  try {
    const ledger = parseMaskLedger('{}'), warnings = [];
    const { webp } = await optimizeImages(entries, ledger, 'auto', dir, warnings);
    assert.equal(webp.encoder, null);
    assert.match(warnings.join('\n'), /webpUnavailable/);
    assert.deepEqual(entries.map(entry => entry.name), ['evidence/capture.png']);
    assert.deepEqual(await readFile(entries[0].path), png);
    await assert.rejects(optimizeImages(entries, ledger, 'required', dir, []), /Pillow/);
    pySupportsWebp = true;
    const required = await optimizeImages([], ledger, 'required', dir, []);
    assert.equal(required.webp.encoder, 'pillow');
    assert.equal(required.webp.converted, 0);
    assert.deepEqual(spawn.mock.calls.map(call => call.arguments[0]), Array(3).fill(['python', 'python3', 'py']).flat());
  } finally {
    spawn.mock.restore();
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.BDD_WEBP_ENCODER;
    else process.env.BDD_WEBP_ENCODER = previous;
  }
});

test('Pillow keeps transparent RGB exact and rejects unsupported depths, oversized and multi-frame inputs', async t => {
  const dir = await temp(t);
  const script = [
    'import pathlib, runpy, sys',
    'from unittest.mock import patch',
    'helper, folder = sys.argv[1], pathlib.Path(sys.argv[2])',
    'codec = runpy.run_path(helper)',
    'if not codec["check"]()["ok"]: sys.exit(77)',
    'from PIL import Image',
    'with Image.new("RGB",(1024,513)) as rgb, Image.new("RGBA",rgb.size,(0,0,0,255)) as rgba:',
    '    convert_strip = Image.Image.convert',
    '    def bounded(self,*args,**kwargs):',
    '        assert self.width*self.height*4 <= 1024*1024, "expanded the full comparison image"',
    '        return convert_strip(self,*args,**kwargs)',
    '    with patch.object(Image.Image,"convert",bounded):',
    '        assert codec["_same_rgba"](rgb,rgba)',
    '        rgba.putpixel((1023,512),(0,0,0,254))',
    '        assert not codec["_same_rgba"](rgba,rgb)',
    'with Image.new("RGBA", (1024,513)) as a, a.copy() as b:',
    '    assert codec["_same_rgba"](a,b)',
    '    b.putpixel((1023,512), (1,2,3,0))',
    '    assert not codec["_same_rgba"](a,b)',
    'with Image.new("RGBA", (128,64)) as a, a.copy() as b:',
    '    assert codec["_same_rgba"](a,b)',
    '    b.putpixel((127,63), (1,2,3,0))',
    '    assert not codec["_same_rgba"](a,b)',
    'files = [("gif","GIF",Image.new("P",(8,8)),{}, "cannot identify"),',
    '         ("wide","PNG",Image.new("1",(16384,1)),{}, "dimension limit"),',
    '         ("tall","PNG",Image.new("1",(1,16384)),{}, "dimension limit"),',
    '         ("animated","PNG",Image.new("RGB",(8,8)),dict(save_all=True,append_images=[Image.new("RGB",(8,8),"white")]),"single-frame"),',
    '         ("16bit","PNG",Image.new("I;16",(64,64),1000),{}, "bit depth")]',
    'for name, fmt, image, options, message in files:',
    '    source, dest = folder / (name + ".png"), folder / (name + ".webp")',
    '    image.save(source, format=fmt, **options)',
    '    original = source.read_bytes()',
    '    try: codec["convert"](str(source), str(dest))',
    '    except (ValueError, OSError) as error: assert message in str(error), error',
    '    else: raise AssertionError(name + " accepted")',
    '    assert source.read_bytes() == original and not dest.exists()',
    'assert codec["MAX_PIXELS"] == 32_000_000',
    'with patch.dict(codec["convert"].__globals__, {"MAX_PIXELS": 64}):',
    '    for size in [(8,8), (9,8)]:',
    '        sample = folder / "pixel-limit.png"',
    '        with Image.new("1", size) as image: image.save(sample)',
    '        try:',
    '            with codec["_rgba"](sample, "PNG") as loaded: assert loaded.size == size',
    '        except ValueError as error: assert size == (9,8) and "pixel limit" in str(error), error',
    '        else: assert size == (8,8), "oversized input accepted"',
    'src, dst = folder / "列表 首頁.png", folder / "列表 首頁.webp"',
    'with Image.new("RGBA", (200,100), (51,102,153,255)) as image:',
    '    image.putpixel((3,3),(10,20,30,0))',
    '    image.save(src)',
    'with patch.object(Image.Image,"convert",side_effect=AssertionError("redundant RGBA conversion")):',
    '    with codec["_rgba"](str(src), "PNG") as loaded: assert loaded.getpixel((3,3)) == (10,20,30,0)',
    'for mode, color in [("RGB", (4,5,6)), ("P", 2), ("LA", (10,0)), ("1", 1)]:',
    '    with Image.new(mode,(3,4),color) as image:',
    '        opts = {"transparency": color} if mode in ("RGB","P") else {}',
    '        test_file = folder / (mode + ".png")',
    '        image.save(test_file, **opts)',
    '    with Image.open(test_file) as stored, codec["_rgba"](test_file,"PNG") as checked:',
    '        assert checked.mode == "RGBA" and checked.tobytes() == stored.convert("RGBA").tobytes()',
    '    with codec["_rgba"](test_file,"PNG",allow_rgb=True) as checked: assert checked.mode == "RGBA"',
    'opaque = folder / "opaque.png"',
    'with Image.new("RGB",(40,30),"green") as image: image.save(opaque)',
    'with patch.object(Image.Image,"convert",side_effect=AssertionError("unnecessary opaque RGB expansion")):',
    '    assert codec["convert"](opaque,dst)["identical"]',
    'for channel in range(4):',
    '    with Image.new("RGBA",(9,7)) as a, a.copy() as b:',
    '        values=[0,0,0,0]; values[channel]=1; b.putpixel((8,6),tuple(values))',
    '        assert codec["_same_rgba"](a,b) == (a.tobytes() == b.tobytes())',
    'result = codec["convert"](str(src),str(dst))',
    'assert result["identical"] and result["webpBytes"] < result["sourceBytes"]',
    'cache = folder / "cache"',
    'def cached(): return codec["convert"](src, dst, only_smaller=True, cache_dir=str(cache))',
    'assert cached()["identical"]',
    'saved = dst.read_bytes()',
    'with patch.object(Image.Image,"save",side_effect=AssertionError("cache miss")):',
    '    assert cached()["cacheHit"] and dst.read_bytes() == saved',
    'record, = cache.glob("*.cache")',
    'record.write_bytes(b"broken")',
    'assert not cached().get("cacheHit") and dst.read_bytes() == saved',
    'import hashlib',
    'with Image.new("RGBA",(200,100),"red") as wrong: wrong.save(dst,"WEBP",lossless=True)',
    'wrong_bytes = dst.read_bytes()',
    'record.write_bytes(hashlib.sha256(wrong_bytes).digest() + wrong_bytes)',
    'assert not cached().get("cacheHit") and dst.read_bytes() == saved',
    'assert cached()["cacheHit"]',
    'alias = folder / "same.png"; alias.hardlink_to(src)',
    'original = src.read_bytes()',
    'for same in [src, alias]:',
    '    try: codec["convert"](src,same)',
    '    except ValueError as error: assert "same file" in str(error)',
    '    else: raise AssertionError("source was overwritten")',
    '    assert src.read_bytes() == original',
    'with Image.new("RGB",(100,50),"blue") as image:',
    '    oriented = folder / "orientation.jpg"; exif = Image.Exif(); exif[274] = 6; image.save(oriented,exif=exif)',
    '    try: codec["convert"](oriented,folder/"rotated.webp")',
    '    except ValueError as error: assert "orientation" in str(error)',
    '    else: raise AssertionError("rotated source was flattened")',
    '    assert not (folder/"rotated.webp").exists()',
    '    from PIL import ImageCms',
    '    icc = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()',
    '    profiled = folder / "profile.png"; image.save(profiled,icc_profile=icc)',
    '    assert codec["convert"](profiled,dst)["identical"]',
    '    with Image.open(dst) as image_out: assert image_out.info["icc_profile"] == icc',
    '    from contextlib import contextmanager',
    '    original_rgba = codec["_rgba"]',
    '    @contextmanager',
    '    def changed_profile(file, image_format, **options):',
    '        with original_rgba(file, image_format, **options) as decoded:',
    '            if image_format == "WEBP": decoded.info["icc_profile"] = b"changed profile"',
    '            yield decoded',
    '    with patch.dict(codec["convert"].__globals__, {"_rgba": changed_profile}):',
    '        assert not codec["convert"](profiled,dst)["identical"]',
    'import io, json',
    'job = json.dumps({"source": str(src), "destination": str(dst)})',
    'output = io.StringIO()',
    'with patch.object(sys, "stdin", io.StringIO(job + "\\ninvalid JSON\\n" + job)), patch.object(sys, "stdout", output):',
    '    codec["batch"]()',
    'first, invalid, last = map(json.loads, output.getvalue().splitlines())',
    'assert first["identical"] and invalid["error"] and last == first',
    'import random',
    'with Image.frombytes("RGB",(128,128),random.Random(7).randbytes(128*128*3)) as noise:',
    '    jpg = folder / "noise.jpg"; noise.save(jpg,quality=20)',
    'from unittest.mock import Mock',
    'rgba = Mock(wraps=codec["_rgba"])',
    'with patch.dict(codec["convert"].__globals__, {"_rgba": rgba}):',
    '    result = codec["convert"](jpg,dst,only_smaller=True)',
    '    assert result["notSmaller"] and result["webpBytes"] >= result["sourceBytes"]',
    '    assert rgba.call_count == 1, "unneeded WebP decode"',
  ].join('\n');
  for (const [command, ...args] of [['python'], ['python3'], ['py', '-3']]) {
    const check = childProcess.spawnSync(command, [...args, '-c', script, helper, dir], { encoding: 'utf8', windowsHide: true });
    if (check.error?.code === 'ENOENT' || check.status === 77 || check.status === 9009) continue;
    assert.ifError(check.error);
    assert.equal(check.status, 0, check.stderr);
    return;
  }
  t.skip('Requires Python with Pillow WebP support');
});
