// Persistent storage for what must survive a restart: the school's enrolled
// tablets (their number, a hash of their secret, when they were last seen
// and an optional staff note), and saved lesson setups (a lesson name and
// its on-task sites).
//
// Deliberately NOT stored: pupil names, lessons or what pupils are doing.
// Those live in memory only (see hub.js) and vanish when the lesson ends.
// This is "data minimisation" by design. Change it only after agreeing
// with the Data Protection Officer.
//
// Storage is a single JSON file, which is fine for a one-school prototype.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { normaliseDomainList } from './domains.js';

const EMPTY = { tablets: [], setupCodes: [], lessonSetups: [] };
const MAX_LESSON_SETUPS = 50;
export const NOTE_MAX_LENGTH = 80;

// Codes avoid characters that are easy to confuse (0/O, 1/I/L).
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const SETUP_CODE_TTL_MS = 24 * 60 * 60 * 1000; // one day

export function newId() {
  return crypto.randomBytes(8).toString('hex');
}

export function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function randomCode(length) {
  let code = '';
  for (let i = 0; i < length; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return code;
}

export function normaliseCode(input) {
  return String(input || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

// Tablet labels as written on the sticker: "7", "07", "A12", "T-3".
// Leading zeros are dropped from plain numbers so "07" and "7" are the same tablet.
export function normaliseTabletNumber(input) {
  let s = String(input ?? '').trim().toUpperCase().replace(/\s+/g, '');
  if (/^\d+$/.test(s)) s = String(Number(s));
  return /^[A-Z0-9-]{1,8}$/.test(s) ? s : null;
}

const SEEN_SAVE_EVERY_MS = 10 * 60 * 1000;

export class Store {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = structuredClone(EMPTY);
    if (filePath && fs.existsSync(filePath)) {
      const loaded = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      this.data = {
        tablets: loaded.tablets || [],
        setupCodes: loaded.setupCodes || [],
        lessonSetups: loaded.lessonSetups || [],
      };
    }
  }

  save() {
    if (!this.filePath) return; // in-memory mode (tests)
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    // Write to a temp file then rename, so a crash never leaves a half-written file.
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.filePath);
  }

  // ---- Setup codes ----------------------------------------------------------

  // A setup code can be used for many tablets during one day, so IT can set
  // up a whole trolley with one code.
  createSetupCode() {
    const now = Date.now();
    this.data.setupCodes = this.data.setupCodes.filter((c) => c.expiresAt > now);
    const entry = { code: randomCode(8), expiresAt: now + SETUP_CODE_TTL_MS };
    this.data.setupCodes.push(entry);
    this.save();
    return entry;
  }

  isValidSetupCode(code) {
    const c = normaliseCode(code);
    return this.data.setupCodes.some((s) => s.code === c && s.expiresAt > Date.now());
  }

  // ---- Tablets --------------------------------------------------------------

  listTablets() {
    return [...this.data.tablets].sort((a, b) =>
      a.number.localeCompare(b.number, undefined, { numeric: true }));
  }

  getTablet(id) {
    return this.data.tablets.find((t) => t.id === id) || null;
  }

  // Enrols a tablet. Re-using a number replaces the old tablet with that
  // number (e.g. after a factory reset). Returns the tablet's secret token,
  // which is shown to the tablet once; only its hash is kept.
  enrolTablet(setupCode, numberInput) {
    if (!this.isValidSetupCode(setupCode)) return { error: 'Setup code not recognised or expired' };
    const number = normaliseTabletNumber(numberInput);
    if (!number) return { error: 'Enter the number on the tablet sticker (letters, numbers or -)' };
    const replaced = this.data.tablets.find((t) => t.number === number) || null;
    this.data.tablets = this.data.tablets.filter((t) => t.number !== number);
    const token = crypto.randomBytes(32).toString('base64url');
    const tablet = { id: newId(), number, tokenHash: hashToken(token), enrolledAt: Date.now() };
    this.data.tablets.push(tablet);
    this.save();
    return { tablet, token, replaced };
  }

  tabletForToken(token) {
    if (!token) return null;
    const h = hashToken(token);
    return this.data.tablets.find((t) => t.tokenHash === h) || null;
  }

  // When the tablet last connected, kept on disk so it survives a hub
  // restart. Only the tablet, never who was using it. To keep disk writes
  // low it is saved at most every 10 minutes, unless force is set.
  recordSeen(id, at = Date.now(), force = false) {
    const t = this.getTablet(id);
    if (!t) return;
    const due = force || !t.lastSeen || at - t.lastSeen >= SEEN_SAVE_EVERY_MS;
    if (!due) return;
    t.lastSeen = at;
    this.save();
  }

  // A short note from staff, e.g. "Away for repair". Empty clears it.
  setTabletNote(id, input) {
    const t = this.getTablet(id);
    if (!t) return null;
    const note = String(input ?? '').replace(/\s+/g, ' ').trim().slice(0, NOTE_MAX_LENGTH);
    if (note) t.note = note;
    else delete t.note;
    this.save();
    return t;
  }

  removeTablet(id) {
    this.data.tablets = this.data.tablets.filter((t) => t.id !== id);
    this.save();
  }

  // ---- Saved lesson setups ---------------------------------------------------
  // A lesson name and its on-task sites, e.g. "S3 Science" with Teams and
  // Achieve, so a teacher can start the same kind of lesson in one tap.
  // Shared by everyone who signs in. Nothing about pupils.

  listLessonSetups() {
    return [...this.data.lessonSetups].sort((a, b) =>
      a.title.localeCompare(b.title, 'en-GB', { numeric: true, sensitivity: 'base' }));
  }

  // Saving with the same name as an existing setup replaces it.
  saveLessonSetup({ title, allowedDomains } = {}) {
    const name = String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (!name) return { error: 'Give the lesson a name first' };
    const domains = normaliseDomainList(allowedDomains);
    if (!domains.length) return { error: 'Choose at least one on-task site first' };
    const existing = this.data.lessonSetups.find((s) => s.title.toLowerCase() === name.toLowerCase());
    if (!existing && this.data.lessonSetups.length >= MAX_LESSON_SETUPS) {
      return { error: `There are already ${MAX_LESSON_SETUPS} saved setups. Delete one first.` };
    }
    const setup = { id: existing ? existing.id : newId(), title: name, allowedDomains: domains, savedAt: Date.now() };
    this.data.lessonSetups = this.data.lessonSetups.filter((s) => s !== existing);
    this.data.lessonSetups.push(setup);
    this.save();
    return { setup, replaced: !!existing };
  }

  deleteLessonSetup(id) {
    const setup = this.data.lessonSetups.find((s) => s.id === id) || null;
    if (setup) {
      this.data.lessonSetups = this.data.lessonSetups.filter((s) => s !== setup);
      this.save();
    }
    return setup;
  }
}
