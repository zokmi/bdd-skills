import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

// 忽略 checkout 換行差異，其餘從簽章至結尾逐字相同。
const product = readFileSync('skills/bdd-local-test/scripts/lib/mask-rectangles.cs', 'utf8').replaceAll('\r\n', '\n');
const proof = readFileSync('experiments/pdd-mask/src/MaskRectangles.cs', 'utf8').replaceAll('\r\n', '\n');
const method = /^    public static bool HasArea\(int x, int y, int right, int bottom\)\n    \{\n        return [^;\n]+;\n    \}$/gm;
const matches = product.match(method);
assert.equal(matches?.length, 1);
assert.deepEqual(proof.match(method), matches);
assert.equal(product.match(/HasArea\(/g)?.length, 2);
assert.match(product, /int x = Math.max\(0, rule.rect\[0\]\), y = Math.Max\(0, rule.rect\[1\]\);\s+int right = Math.Min\(canvas.Width, rule.rect\[2\]\), bottom = Math.Min\(canvas.Height, rule.rect\[3\]\);\s+if \(!HasArea\(x, y, right, bottom\)\) throw new InvalidDataException\(/i);
assert.equal(product.match(/graphics\.FillRectangle\(/g)?.length, 1);
assert.ok(product.indexOf('graphics.FillRectangle(brush, x, y, right - x, bottom - y);') > product.indexOf('if (!HasArea'));
console.log('method', createHash('sha256').update(matches[0]).digest('hex'));
