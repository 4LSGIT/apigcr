'use strict';
/**
 * lib/storageFolderCheck.js — are the folder NAMES a `storage_folders` tree
 * would produce legal on the firm's storage provider? (storage-seam D4b,
 * ref/DOCUMENTS_V3_DESIGN.md §5 item 2: name legality is per provider.)
 *
 * The check runs when the setting is SAVED (lib/settingsRegistry.js, the
 * `storage_folders` entry's `check`), so an author learns at the editor that a
 * name cannot exist — not weeks later from a case whose folder was never made.
 *
 * What is checked is the LITERAL text of each path segment. A placeholder
 * ({{lfm_name}}) stands for a value nobody knows at save time, so:
 *   - a segment that is only placeholders is not judged at all
 *     ({{contact_folder}} is a whole path);
 *   - elsewhere each placeholder is read as one ordinary character, which
 *     keeps what surrounds it in place: " {{lfm_name}} - {{number}}" is judged
 *     as " x - x".
 * Leading spaces are the provider's to allow or refuse (Dropbox keeps them,
 * and this firm's sort order depends on it).
 *
 * The END of a segment is judged as the folder writers leave it: they strip
 * trailing periods and spaces from every segment after substitution
 * (caseService._trimPathSegments; the provider's `trimEnd`), so a template may
 * end a segment in a space and the stored value keeps it byte for byte. A
 * segment with nothing left after that strip is refused: its folder level
 * would silently vanish from the path.
 *
 * What is refused is what the PROVIDER cannot hold (`nameRules.canStore`), not
 * the writers' file-name convention (`validateName`): Dropbox stores a colon,
 * and {{case_type_full}} puts one in a folder name by design.
 *
 * Every step is linear in the value: any login that may edit firm settings
 * sends it, up to the route's 60,000 characters.
 *
 * Pure: the rules come in as an argument (a provider's `nameRules`).
 */

const PLACEHOLDER = /\{\{\w+\}\}/g;   // linear: \w+ cannot cross a brace

/** @returns {string|null} the reason this segment cannot be a name, or null */
function segmentProblem(segment, nameRules) {
  // No literal text: a leading "/" or a doubled one (no name), or placeholders only.
  if (segment.replace(PLACEHOLDER, '') === '') return null;
  let name = segment.replace(PLACEHOLDER, 'x');
  if (typeof nameRules.trimEnd === 'function') {
    name = nameRules.trimEnd(name);
    if (name === '') return 'nothing is left of it once the trailing periods and spaces are removed';
  }
  const r = nameRules.canStore(name);
  return r && r.ok === false ? (r.reason || 'not allowed') : null;
}

/** A name for a message: the reason matters, not 60,000 characters of it. */
const _short = (s) => (s.length > 80 ? `${s.slice(0, 77)}...` : s);

function pathProblem(template, where, nameRules) {
  if (typeof template !== 'string') return null;
  for (const segment of template.split('/')) {
    const reason = segmentProblem(segment, nameRules);
    if (reason) return `the folder name ${JSON.stringify(_short(segment))} (${where}) cannot be used on this storage: ${reason}`;
  }
  return null;
}

function blockProblem(block, where, nameRules) {
  if (!block || typeof block !== 'object' || Array.isArray(block)) return null;
  for (const [key, value] of Object.entries(block)) {
    if (key === 'subfolders') {
      if (!Array.isArray(value)) continue;
      for (const sub of value) {
        const p = pathProblem(sub, `${where}, subfolders`, nameRules);
        if (p) return p;
      }
    } else {
      const p = pathProblem(value, `${where}, ${key}`, nameRules);
      if (p) return p;
    }
  }
  return null;
}

/**
 * The first name in a `storage_folders` tree the provider would not accept.
 * Shape is not judged here: anything that is not a template string is skipped.
 *
 * @param {object} tree       { case: { <stage>: { default, subfolders, "Type:Subtype"… } }, contact: {…} | null }
 * @param {object} nameRules  a provider's nameRules (canStore(name) -> { ok, reason? }, trimEnd(name)?)
 * @returns {string|null}     a sentence for the editor, or null
 */
function problem(tree, nameRules) {
  if (!tree || typeof tree !== 'object' || Array.isArray(tree)) return null;
  if (!nameRules || typeof nameRules.canStore !== 'function') {
    throw new Error('storageFolderCheck: nameRules.canStore is required');
  }
  const stages = tree.case && typeof tree.case === 'object' && !Array.isArray(tree.case) ? tree.case : {};
  for (const [stage, block] of Object.entries(stages)) {
    const p = blockProblem(block, `case, ${stage}`, nameRules);
    if (p) return p;
  }
  return blockProblem(tree.contact, 'contact', nameRules);
}

module.exports = { problem, segmentProblem };
