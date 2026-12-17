// Extract and resolve targets without opening them or making network requests.
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

const MAX_PATH_CONTINUATION_LINES = 4;
const MIN_WRAPPED_URL_LENGTH = 60;

// OSC 8: ESC ] 8 ; parameters ; destination, terminated by BEL or ESC backslash.
const OSC8_LINK = /\x1b\]8;[^;]*;([^\x07\x1b]+)(?:\x07|\x1b\\)/g;

// Prefer full URLs/paths over bare filenames so URL fragments are not separate targets.
const TARGET_TOKEN =
  /(?:https?:\/\/|file:\/\/|~\/|\.\.?\/|\/)[^\s<>"'`]+|(?:[\w@.-]+\/)+[^\s<>"'`]+|[\w@.-]+\.[a-zA-Z\d]{1,12}(?::\d+(?::\d+)?)?/g;

/** Remove surrounding prose punctuation, keeping balanced brackets in URLs. */
export function clean(value) {
  let cleaned = value.trim().replace(/[.,;:]+$/, '');
  const brackets = [
    [')', '('],
    [']', '['],
    ['}', '{'],
  ];

  for (const [closing, opening] of brackets) {
    while (
      cleaned.endsWith(closing) &&
      cleaned.split(closing).length > cleaned.split(opening).length
    ) {
      cleaned = cleaned.slice(0, -1);
    }
  }

  return cleaned;
}

/** Return a supported web target or an existing local file/folder. */
export function target(value, cwd) {
  // Check the literal filename first: punctuation may be part of a real name.
  const candidates = [...new Set([value.trim(), clean(value)])];

  for (let candidate of candidates) {
    try {
      if (/^https?:\/\//i.test(candidate)) {
        candidate = clean(candidate);
        const url = new URL(candidate);

        if (!url.hostname || /[\s\x00-\x1f]/.test(candidate)) {
          continue;
        }

        // Preserve the original query encoding instead of serializing the URL.
        return { value: candidate, kind: 'web' };
      }

      if (/^file:\/\//i.test(candidate)) {
        candidate = fileURLToPath(new URL(candidate));
      } else if (/^[a-z][a-z\d+.-]*:/i.test(candidate)) {
        continue;
      } else {
        candidate = resolve(cwd, candidate.replace(/^~(?=\/|$)/, homedir()));
      }

      if (existsSync(candidate)) {
        return {
          value: candidate,
          kind: statSync(candidate).isDirectory() ? 'folder' : 'file',
        };
      }

      // Compiler output often appends :line:column; macOS cannot open that suffix.
      const withoutLine = candidate.replace(/:\d+(?::\d+)?$/, '');
      if (withoutLine !== candidate && existsSync(withoutLine)) {
        return { value: withoutLine, kind: 'file' };
      }
    } catch {
      // Invalid URLs, remote file hosts, and inaccessible files are not targets.
    }
  }

  return null;
}

const WEB_CONTINUATION = /^\s*([^\s<>"'\x60]+)/;

function recoverWeb(value, row, lines, wrapped) {
  if (value.length < MIN_WRAPPED_URL_LENGTH && !wrapped) return null;

  // Visible snapshots lack soft-wrap flags. Use the first row's width
  // (including any prompt) and stop after the first short continuation.
  const width = lines[row].trimEnd().length;
  let joined = value;
  let end = row;
  for (let i = row + 1; i < lines.length; i++) {
    const match = lines[i].match(WEB_CONTINUATION);
    const token = match?.[1];
    if (!token || /^[*>│]|^file:\/\/|^~\//.test(token)) break;

    // OAuth scopes and redirect parameters can start a row with a scheme.
    if (/^https?:\/\//.test(token) && !/(?:%20|=)$/.test(joined)) break;
    const query = joined.includes('?');
    if (!query && /[.,;)]$/.test(joined)) break;
    const opaqueQueryPart =
      query &&
      match[0].length === lines[i].length &&
      (token.length === width || end > row || /[=&]$/.test(joined));
    if (!/[/?&=%#]/.test(token) && !opaqueQueryPart) break;

    joined += token;
    end = i;
    if (token.length !== width || match[0].length !== lines[i].length) break;
  }

  if (end === row || !target(joined)) return null;
  // Don't offer nested scope URLs separately. Preserve later links on the row.
  for (let i = row + 1; i <= end; i++) {
    lines[i] = lines[i].replace(WEB_CONTINUATION, '');
  }
  return joined;
}

function recoverContinuation(value, row, lines, cwd, wrapped) {
  if (/^https?:\/\//.test(value)) return recoverWeb(value, row, lines, wrapped);

  let joined = value;
  let recovered = null;

  for (
    let offset = 1;
    offset <= MAX_PATH_CONTINUATION_LINES && row + offset < lines.length;
    offset++
  ) {
    const nextLine = lines[row + offset].trim();

    // Stop at prose, pane borders, blank lines, or a distinct new URL/path.
    if (!nextLine || /^[#*>│]|^(?:https?|file):\/\/|^~\//.test(nextLine)) {
      break;
    }

    // A wrapped path ends at the first space; later words on that row are prose.
    const token = nextLine.split(/\s/, 1)[0];
    const joins = [joined + nextLine, `${joined} ${nextLine}`, joined + token];
    const pathJoin = joins.find((candidate) => {
      const resolved = target(candidate, cwd);
      return resolved && resolved.kind !== 'web';
    });

    if (pathJoin) {
      recovered = pathJoin;
    }

    joined += nextLine;
    const candidate = target(joined, cwd);

    if (!pathJoin && candidate && candidate.kind !== 'web') {
      recovered = joined;
    }
  }

  return recovered;
}

// Spaces can belong to a local path. Try complete word boundaries, longest
// first, so trailing prose is excluded and an existing shorter prefix loses.
function recoverSpacedPath(line, match, cwd) {
  if (/^(?:https?|file):\/\//i.test(match[0])) {
    return null;
  }

  const start = match.index;
  const end = start + match[0].length;
  if (!/^ +\S/.test(line.slice(end))) {
    return null;
  }

  const tail = line.slice(start).split(/[\t<>"'`]/, 1)[0];
  const boundaries = [...tail.matchAll(/ +|$/g)]
    .map((boundary) => boundary.index)
    .filter((boundary) => boundary > match[0].length);

  for (const boundary of boundaries.reverse()) {
    const value = tail.slice(0, boundary);
    const candidate = target(value, cwd);
    if (candidate && candidate.kind !== 'web') {
      return { value, end: start + boundary };
    }
  }

  return null;
}

/** Read plain text and OSC 8 destinations, newest matches first, without duplicates. */
export function extract(text, cwd, ansi = '') {
  const found = [];

  function add(value, order, reconstructed = false) {
    const item = target(value, cwd);

    if (item) {
      found.push({ ...item, order, reconstructed });
    }
  }

  // Hyperlink labels can say only "Docs" while carrying a complete hidden URL.
  // Destinations without a plain-text position appear after the visible matches.
  for (const match of ansi.matchAll(OSC8_LINK)) {
    if (/^(?:https?|file):\/\//i.test(match[1])) {
      add(match[1], -1);
    }
  }

  const lines = stripVTControlCharacters(text).split(/\r?\n/);
  // Terminal wrapping fills the row, so a URL on a row as long as the longest
  // one (even a short URL after prose) was probably cut by the pane width.
  const maxWidth = Math.max(...lines.map((line) => line.trimEnd().length));

  lines.forEach((line, row) => {
    for (const match of line.matchAll(/[`"']([^`"']+)[`"']/g)) {
      add(match[1], row);
    }

    let consumedUntil = 0;
    for (const match of line.matchAll(TARGET_TOKEN)) {
      if (match.index < consumedUntil) {
        continue;
      }
      const spaced = recoverSpacedPath(line, match, cwd);
      if (spaced) {
        add(spaced.value, row);
        consumedUntil = spaced.end;
        continue;
      }
      const value = match[0];
      const endsAtLineBoundary =
        line.slice(match.index + value.length).trim() === '';
      const recovered = endsAtLineBoundary
        ? recoverContinuation(
            value,
            row,
            lines,
            cwd,
            line.trimEnd().length >= maxWidth - 1,
          )
        : null;

      if (recovered) {
        add(recovered, row, true);
      } else {
        add(value, row);
      }
    }
  });

  const seen = new Set();

  return found
    .sort((left, right) => right.order - left.order)
    .filter((item) => {
      if (seen.has(item.value)) {
        return false;
      }

      seen.add(item.value);
      return true;
    })
    .map(({ order, ...item }) => item);
}
