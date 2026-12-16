import { lstat, realpath, readFile } from 'node:fs/promises';
import path from 'node:path';
import { guzhengDenied } from './samples.mjs';

function isWithin(folder, parent) {
  const relative = path.relative(parent, folder);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

export async function privateDirectoryReader(directory, productRoot) {
  try {
    if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw guzhengDenied();
    const root = await realpath(directory);
    if (!(await lstat(root)).isDirectory() || path.relative(path.resolve(directory), root) !== '' ||
        isWithin(root, await realpath(productRoot)) || isWithin(await realpath(productRoot), root)) throw guzhengDenied();
    for (let ancestor = root; ; ancestor = path.dirname(ancestor)) {
      try { await lstat(path.join(ancestor, '.git')); throw guzhengDenied(); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (ancestor === path.dirname(ancestor)) break;
    }
    return async (name, length) => {
      const file = path.join(root, name);
      if (path.dirname(file) !== root || path.relative(file, await realpath(file)) !== '') throw guzhengDenied();
      const stat = await lstat(file);
      if (!stat.isFile() || stat.size !== length) throw guzhengDenied();
      return readFile(file);
    };
  } catch {
    throw guzhengDenied();
  }
}
