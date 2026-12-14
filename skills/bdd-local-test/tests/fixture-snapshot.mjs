import fs from 'node:fs';
import path from 'node:path';

// For tiny, private test seeds only. Keep bytes private and never share inodes.
export function snapshotFixture(root) {
  const dirs = [], files = [];
  function visit(dir) {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const name = path.join(dir, entry.name);
      const file = path.join(root, name);
      if (entry.isDirectory()) {
        dirs.push(name);
        visit(name);
      } else if (entry.isFile()) {
        files.push([name, fs.readFileSync(file), fs.statSync(file).mode & 0o777]);
      } else throw Error('Unexpected fixture entry: ' + name);
    }
  }
  if (!fs.lstatSync(root).isDirectory()) throw Error('Expected fixture directory');
  visit('');
  return destination => {
    fs.mkdirSync(destination);
    for (const dir of dirs) fs.mkdirSync(path.join(destination, dir));
    for (const [name, bytes, mode] of files) {
      fs.writeFileSync(path.join(destination, name), bytes, { flag: 'wx', mode });
    }
  };
}
