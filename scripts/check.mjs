// Pre-deploy checks. Run from anywhere: node scripts/check.mjs
// No dependencies. Exits 1 if anything fails. firebase.json runs it before every
// hosting and functions deploy, and GitHub runs it on every pull request.
//
// 1. Every inline <script> block parses, checked individually.
// 2. Every standalone .js file parses.
// 3. Every .json file (and .firebaserc) parses.
// 4. Every $('id') lookup in a page has a matching id in that page. A missing one makes
//    $('id').addEventListener(...) throw at load, which stops the whole app from starting.
// 5. Every Firebase SDK function a page calls is imported or declared there.
// 6. Every setDoc on config/appearance uses merge: true, so saving a theme can't wipe the
//    banner photos or the digest switch.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = mkdtempSync(path.join(tmpdir(), 'hom-check-'));
const failures = [];
const counts = { html: 0, blocks: 0, js: 0, json: 0, ids: 0, appearanceWrites: 0 };

// SDK functions this kind of app is likely to reach for. Add to it if a new one is used.
const FIREBASE_FUNCTIONS = [
  'initializeApp', 'getAuth', 'onAuthStateChanged', 'signInWithEmailAndPassword', 'createUserWithEmailAndPassword',
  'signOut', 'sendPasswordResetEmail', 'sendEmailVerification', 'updatePassword', 'updateProfile',
  'getFirestore', 'doc', 'getDoc', 'getDocs', 'setDoc', 'updateDoc', 'deleteDoc', 'addDoc', 'collection',
  'collectionGroup', 'query', 'orderBy', 'limit', 'where', 'startAfter', 'onSnapshot', 'serverTimestamp',
  'arrayUnion', 'arrayRemove', 'increment', 'deleteField', 'writeBatch', 'runTransaction',
  'getStorage', 'ref', 'uploadBytes', 'uploadBytesResumable', 'getDownloadURL', 'deleteObject', 'listAll',
  'getFunctions', 'httpsCallable',
];

const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' })
  .split('\0').filter(Boolean);
const read = (file) => readFileSync(path.join(root, file), 'utf8');
const lineAt = (text, index) => text.slice(0, index).split('\n').length;

// Parses with node --check. `ext` picks the grammar: .mjs for modules, .cjs for CommonJS.
function nodeCheck(label, code, ext) {
  const target = path.join(tmp, `check${ext}`);
  writeFileSync(target, code);
  const result = spawnSync(process.execPath, ['--check', target], { encoding: 'utf8' });
  if (result.status !== 0) failures.push(result.stderr.split(/\r?\n\r?\n/)[0].replaceAll(target, label).replace('file://', ''));
}

function checkInlineScripts(file, html) {
  // Browsers do not run scripts inside HTML comments, so match and skip those.
  const tag = /<!--[\s\S]*?-->|<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  for (const match of html.matchAll(tag)) {
    const [, attrs, code] = match;
    if (code === undefined || /\bsrc\s*=/i.test(attrs)) continue;
    const type = attrs.match(/\btype\s*=\s*["']?([^"'\s>]+)/i)?.[1].toLowerCase() ?? '';
    const isModule = type === 'module';
    if (!isModule && !['', 'text/javascript', 'application/javascript'].includes(type)) continue;

    counts.blocks++;
    const firstLine = lineAt(html, match.index + match[0].indexOf('>') + 1);
    if (isModule) {
      nodeCheck(file, '\n'.repeat(firstLine - 1) + code, '.mjs');
      checkFirebaseImports(file, code, firstLine);
    } else {
      try {
        new vm.Script(code, { filename: file, lineOffset: firstLine - 1 });
      } catch (error) {
        failures.push(error.stack.split('\n\n')[0]);
      }
    }
  }
}

function checkFirebaseImports(file, code, firstLine) {
  const imported = new Set([...code.matchAll(/^import\s*\{([^}]*)\}/gm)]
    .flatMap(([, names]) => names.split(',').map((name) => name.trim().split(/\s+as\s+/).pop())));
  for (const name of FIREBASE_FUNCTIONS) {
    if (imported.has(name) || new RegExp(`\\b(?:function|const|let|var)\\s+${name}\\b`).test(code)) continue;
    const call = code.search(new RegExp(`(?<![\\w$.'"\`/-])${name}\\(`));
    if (call !== -1) failures.push(`${file}:${firstLine + lineAt(code, call) - 1}\n${name}() is called but never imported from the Firebase SDK.`);
  }
}

function checkIds(file, html) {
  const defined = new Set([
    ...html.matchAll(/\bid\s*=\s*["']([^"'$]+)["']/g),
    ...html.matchAll(/setAttribute\(\s*['"]id['"]\s*,\s*['"]([^'"]+)['"]/g),
  ].map((match) => match[1]));
  const reported = new Set();
  for (const match of html.matchAll(/(?:\$|\bgetElementById)\(\s*(['"])([^'"$]+)\1\s*\)/g)) {
    const id = match[2];
    counts.ids++;
    if (defined.has(id) || reported.has(id)) continue;
    reported.add(id);
    failures.push(`${file}:${lineAt(html, match.index)}\nNothing on the page has the id "${id}".`);
  }
}

// Returns the text of a call from its opening parenthesis to the matching one, skipping strings.
function callText(source, open) {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const c = source[i];
    if (c === "'" || c === '"' || c === '`') {
      for (i++; i < source.length && source[i] !== c; i++) if (source[i] === '\\') i++;
    } else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return source.slice(open, i + 1);
  }
  return source.slice(open);
}

function checkAppearanceWrites(file, source) {
  for (const match of source.matchAll(/\bsetDoc\s*\(/g)) {
    const call = callText(source, match.index + match[0].length - 1);
    if (!/^\(\s*doc\s*\([^)]*['"]config['"]\s*,\s*['"]appearance['"]\s*\)/.test(call)) continue;
    counts.appearanceWrites++;
    if (!/\{\s*merge\s*:\s*true\s*\}\s*,?\s*\)$/.test(call)) {
      failures.push(`${file}:${lineAt(source, match.index)}\nWrite to config/appearance without { merge: true }. This wipes every field not in the payload.`);
    }
  }
}

try {
  for (const file of files) {
    if (file.endsWith('.html')) {
      const html = read(file);
      counts.html++;
      checkInlineScripts(file, html);
      checkIds(file, html);
      checkAppearanceWrites(file, html);
    } else if (file.endsWith('.js')) {
      counts.js++;
      nodeCheck(file, read(file), '.cjs');
    } else if (file.endsWith('.json') || file === '.firebaserc') {
      counts.json++;
      try {
        JSON.parse(read(file));
      } catch (error) {
        failures.push(`${file}\n${error.message}`);
      }
    }
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`Checked ${counts.blocks} inline scripts in ${counts.html} pages, ${counts.js} JS files, ${counts.json} JSON files, ${counts.ids} id lookups, ${counts.appearanceWrites} config/appearance writes.`);
if (failures.length) {
  console.error(`\n${failures.length} problem(s):\n\n${failures.join('\n\n')}`);
  process.exit(1);
}
console.log('All checks passed.');
