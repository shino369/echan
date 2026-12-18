// DSH composes this home overlay after each profile. Keep YAML tags such as
// !!js as data. Never evaluate them, or remove a user's unrelated plugin.
import { createRequire } from 'node:module';
import path from 'node:path';

const ID = 'echan-dsh';

/**
 * @param {string} text
 * @param {string} [clone] Omit to uninstall.
 */
export function patchDsh(text, clone) {
  // Other CLI commands also run from a fresh clone before pnpm install.
  /** @type {typeof import('yaml')} */
  const { parseDocument, isMap, isSeq } = createRequire(import.meta.url)('yaml');
  // Treat scalars as strings so unrelated numeric IDs retain every digit.
  /** @type {import('yaml').Document} */
  const doc = parseDocument(text, { schema: 'failsafe' });
  if (!doc.contents) doc.contents = doc.createNode([]);
  if (doc.errors.length || !isSeq(doc.contents))
    return { refused: 'Expected a valid YAML patch list. Fix the file and retry.' };
  const list = doc.contents;
  const name = clone && path.resolve(clone, 'hooks', 'echan', 'dsh.js').replaceAll(path.sep, '/');
  for (const [i, row] of list.items.entries()) {
    if (!isMap(row)) continue;
    const insert = row.get('insert');
    if (!isSeq(insert)) continue;
    for (const [j, plugin] of insert.items.entries()) {
      if (!isMap(plugin) || plugin.get('id') !== ID) continue;
      const current = plugin.get('name');
      if (typeof current !== 'string' || !current.endsWith('/hooks/echan/dsh.js'))
        return { refused: 'Another plugin owns the echan-dsh ID. Resolve the conflict first.' };
      if (name === current) return { text };
      if (name) plugin.set('name', name);
      else if (insert.items.length === 1) list.delete(i);
      else insert.delete(j);
      return { text: doc.toString({ lineWidth: 0 }) };
    }
  }
  if (!name) return { text };
  list.add(doc.createNode({ insert: [{ id: ID, name }] }));
  return { text: doc.toString({ lineWidth: 0 }) };
}
