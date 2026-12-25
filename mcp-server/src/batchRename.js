// Pure planning logic for batch_rename: turns rules into a list of { path, newName }.
// Kept free of I/O so it can be previewed (dry run) and unit-tested.

const MAX_NAME_BYTES = 255;

/** Splits "photo.final.JPG" into { stem: "photo.final", ext: ".JPG" }. Dotfiles have no extension. */
export function splitName(name, isDirectory = false) {
  if (isDirectory) return { stem: name, ext: '' };
  const i = name.lastIndexOf('.');
  if (i <= 0) return { stem: name, ext: '' };
  return { stem: name.slice(0, i), ext: name.slice(i) };
}

/** Minimal glob → RegExp: * and ? wildcards, case-insensitive, whole-name match. */
export function globToRegExp(glob) {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

function parentOf(path) {
  const i = path.lastIndexOf('/');
  return i <= 0 ? '/' : path.slice(0, i);
}

function joinPath(dir, name) {
  return dir.endsWith('/') ? dir + name : `${dir}/${name}`;
}

function formatDate(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function validateName(name) {
  if (!name || !name.trim()) return 'name would be empty';
  if (name.includes('/')) return 'name would contain "/"';
  if (name.includes('\0')) return 'name would contain a NUL byte';
  if (name === '.' || name === '..') return 'name would be "." or ".."';
  if (Buffer.byteLength(name, 'utf8') > MAX_NAME_BYTES) return 'name would be longer than 255 bytes';
  return null;
}

/**
 * @param {Array<{name:string,path:string,isDirectory:boolean,modified?:string|null}>} items
 *   The items to rename (already filtered), in no particular order.
 * @param {object} rules
 * @param {Map<string, Set<string>>} [siblingsByParent] Names already present in each parent folder,
 *   used to detect collisions with items that are not part of the plan.
 * @returns {{ plan: Array<{path:string,oldName:string,newName:string,newPath:string,unchanged:boolean}>,
 *             errors: Array<{path:string,error:string}> }}
 */
export function planBatchRename(items, rules = {}, siblingsByParent = new Map()) {
  const {
    find,
    replace = '',
    regex = false,
    ignoreCase = false,
    template = '{name}{ext}',
    extension,
    letterCase = 'none',
    start = 1,
    pad,
    sort = 'name',
  } = rules;

  let findRe = null;
  if (find !== undefined && find !== '') {
    const source = regex ? find : find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try {
      findRe = new RegExp(source, ignoreCase ? 'gi' : 'g');
    } catch (err) {
      throw new Error(`Invalid regular expression in find: ${err.message}`);
    }
  }

  const sorted = [...items].sort((a, b) => {
    if (sort === 'modified') {
      const ta = a.modified ? Date.parse(a.modified) : Infinity;
      const tb = b.modified ? Date.parse(b.modified) : Infinity;
      if (ta !== tb) return ta - tb;
    }
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });

  const width = pad ?? String(start + Math.max(sorted.length - 1, 0)).length;
  const plan = [];
  const errors = [];

  sorted.forEach((item, index) => {
    const { stem, ext } = splitName(item.name, item.isDirectory);
    const newStem = findRe ? stem.replace(findRe, replace) : stem;
    let newExt = ext;
    if (extension !== undefined && !item.isDirectory) {
      const clean = extension.replace(/^\.+/, '');
      newExt = clean ? `.${clean}` : '';
    }
    const n = String(start + index).padStart(width, '0');
    const parent = parentOf(item.path);

    if (template.includes('{date}') && !formatDate(item.modified)) {
      errors.push({ path: item.path, error: 'modification date unknown, cannot use {date}' });
      return;
    }

    let newName = template
      .replaceAll('{name}', newStem)
      .replaceAll('{ext}', newExt)
      .replaceAll('{n}', n)
      .replaceAll('{parent}', parent.split('/').pop() || '')
      .replaceAll('{date}', formatDate(item.modified) ?? '');
    if (letterCase === 'lower') newName = newName.toLowerCase();
    else if (letterCase === 'upper') newName = newName.toUpperCase();
    newName = newName.trim();

    const problem = validateName(newName);
    if (problem) {
      errors.push({ path: item.path, error: problem });
      return;
    }
    plan.push({
      path: item.path,
      oldName: item.name,
      newName,
      newPath: joinPath(parent, newName),
      unchanged: newName === item.name,
    });
  });

  // Collisions: two items → same name, or a target that already exists and is not being renamed away.
  const sources = new Set(plan.map((p) => p.path));
  const byTarget = new Map();
  for (const p of plan) {
    if (p.unchanged) continue;
    if (!byTarget.has(p.newPath)) byTarget.set(p.newPath, []);
    byTarget.get(p.newPath).push(p);
  }
  const bad = new Set();
  for (const [target, group] of byTarget) {
    if (group.length > 1) {
      for (const p of group) {
        errors.push({ path: p.path, error: `${group.length} items would all be named "${p.newName}"` });
        bad.add(p.path);
      }
      continue;
    }
    const p = group[0];
    if (sources.has(target)) {
      errors.push({
        path: p.path,
        error: `"${p.newName}" is itself being renamed in this batch; do it in two passes (e.g. rename to temporary names first)`,
      });
      bad.add(p.path);
      continue;
    }
    const siblings = siblingsByParent.get(parentOf(p.path));
    if (siblings && siblings.has(p.newName)) {
      errors.push({ path: p.path, error: `"${p.newName}" already exists in that folder` });
      bad.add(p.path);
    }
  }

  return { plan: plan.filter((p) => !bad.has(p.path)), errors };
}
