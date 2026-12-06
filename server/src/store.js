// Persistent storage for what must survive a restart:
// - schools: name, council, town, a permanent school code and a hash of the
//   school's shared teacher password;
// - each school's enrolled tablets (their number, a hash of their secret,
//   when they were last seen and an optional staff note);
// - each school's saved lesson setups (a lesson name and its on-task sites).
//
// Deliberately NOT stored: pupil names, lessons or what pupils are doing.
// Those live in memory only (see hub.js) and vanish when the lesson ends.
// This is "data minimisation" by design. Change it only after agreeing
// with the Data Protection Officer.
//
// Storage is a single JSON file, which is fine for a handful of schools.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { normaliseDomainList } from './domains.js';

const EMPTY = { schools: [], tablets: [], setupCodes: [], lessonSetups: [] };
const MAX_LESSON_SETUPS = 50; // per school
export const NOTE_MAX_LENGTH = 80;
export const MIN_PASSWORD_LENGTH = 8;

// Codes avoid characters that are easy to confuse (0/O, 1/I/L).
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const SETUP_CODE_TTL_MS = 24 * 60 * 60 * 1000; // one day
const SCHOOL_CODE_LENGTH = 6;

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

// Passwords are stored as a salted scrypt hash, never as text.
export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 32);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function checkPassword(password, stored) {
  const [kind, salt, hash] = String(stored || '').split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const actual = crypto.scryptSync(String(password ?? ''), Buffer.from(salt, 'base64'), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

function cleanText(input, max) {
  return String(input ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

const SEEN_SAVE_EVERY_MS = 10 * 60 * 1000;

export class Store {
  // firstSchool: { name, password } used once, to create the first school
  // when the file has none (a new hub, or one from before schools existed).
  constructor(filePath, { firstSchool = null } = {}) {
    this.filePath = filePath;
    this.data = structuredClone(EMPTY);
    if (filePath && fs.existsSync(filePath)) {
      const loaded = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      this.data = {
        ...loaded,
        schools: loaded.schools || [],
        tablets: loaded.tablets || [],
        setupCodes: loaded.setupCodes || [],
        lessonSetups: loaded.lessonSetups || [],
      };
    }
    if (!this.data.schools.length && firstSchool) this.migrateToSchools(firstSchool);
  }

  save() {
    if (!this.filePath) return; // in-memory mode (tests)
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    // Write to a temp file then rename, so a crash never leaves a half-written file.
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.filePath);
  }

  // One-off move from the single-school hub: everything that exists becomes
  // the first school's. Tablets keep their keys, so nothing changes on them.
  // A copy of the old file is kept alongside, just in case.
  migrateToSchools({ name, password }) {
    if (this.filePath && fs.existsSync(this.filePath)) {
      const backup = `${this.filePath}.before-schools`;
      if (!fs.existsSync(backup)) fs.copyFileSync(this.filePath, backup);
    }
    const school = this.newSchoolRecord({ name: name || 'Your school', password });
    this.data.schools.push(school);
    for (const list of [this.data.tablets, this.data.setupCodes, this.data.lessonSetups]) {
      for (const item of list) if (!item.schoolId) item.schoolId = school.id;
    }
    // Audit entries from before schools existed belong to this school.
    this.data.legacySchoolId = school.id;
    this.save();
    return school;
  }

  // ---- Schools ----------------------------------------------------------------

  newSchoolRecord({ name, council = '', town = '', password }) {
    let id;
    do id = randomCode(SCHOOL_CODE_LENGTH);
    while (this.data.schools.some((s) => s.id === id));
    return {
      id, // the school code: permanent, unique, shown to staff
      name: cleanText(name, 80),
      council: cleanText(council, 60),
      town: cleanText(town, 60),
      passwordHash: hashPassword(password),
      active: true,
      createdAt: Date.now(),
      lastLoginAt: null,
    };
  }

  get legacySchoolId() {
    return this.data.legacySchoolId || null;
  }

  listSchools() {
    return [...this.data.schools].sort((a, b) => a.name.localeCompare(b.name, 'en-GB', { sensitivity: 'base' }));
  }

  getSchool(id) {
    const code = normaliseCode(id);
    return this.data.schools.find((s) => s.id === code) || null;
  }

  activeSchools() {
    return this.data.schools.filter((s) => s.active);
  }

  createSchool({ name, council, town, password }) {
    if (!cleanText(name, 80)) return { error: "Enter the school's name" };
    if (String(password || '').length < MIN_PASSWORD_LENGTH) return { error: `The password needs at least ${MIN_PASSWORD_LENGTH} characters` };
    const school = this.newSchoolRecord({ name, council, town, password });
    this.data.schools.push(school);
    this.save();
    return { school };
  }

  updateSchool(id, { name, council, town, active } = {}) {
    const school = this.getSchool(id);
    if (!school) return { error: 'School not found' };
    if (name !== undefined) {
      if (!cleanText(name, 80)) return { error: "Enter the school's name" };
      school.name = cleanText(name, 80);
    }
    if (council !== undefined) school.council = cleanText(council, 60);
    if (town !== undefined) school.town = cleanText(town, 60);
    if (active !== undefined) school.active = active === true;
    this.save();
    return { school };
  }

  setSchoolPassword(id, password) {
    const school = this.getSchool(id);
    if (!school) return { error: 'School not found' };
    if (String(password || '').length < MIN_PASSWORD_LENGTH) return { error: `The password needs at least ${MIN_PASSWORD_LENGTH} characters` };
    school.passwordHash = hashPassword(password);
    this.save();
    return { school };
  }

  recordLogin(id, at = Date.now()) {
    const school = this.getSchool(id);
    if (!school) return;
    school.lastLoginAt = at;
    this.save();
  }

  // Removes the school with all its tablets, setup codes and saved setups.
  // Returns the removed tablets so the hub can disconnect them.
  deleteSchool(id) {
    const school = this.getSchool(id);
    if (!school) return null;
    const tablets = this.data.tablets.filter((t) => t.schoolId === school.id);
    this.data.schools = this.data.schools.filter((s) => s !== school);
    this.data.tablets = this.data.tablets.filter((t) => t.schoolId !== school.id);
    this.data.setupCodes = this.data.setupCodes.filter((c) => c.schoolId !== school.id);
    this.data.lessonSetups = this.data.lessonSetups.filter((s) => s.schoolId !== school.id);
    this.save();
    return { school, tablets };
  }

  // ---- Setup codes ----------------------------------------------------------

  // A setup code can be used for many tablets during one day, so IT can set
  // up a whole trolley with one code. The code also says which school the
  // tablet belongs to.
  createSetupCode(schoolId) {
    const now = Date.now();
    this.data.setupCodes = this.data.setupCodes.filter((c) => c.expiresAt > now);
    let code;
    do code = randomCode(8);
    while (this.data.setupCodes.some((c) => c.code === code));
    const entry = { code, schoolId, expiresAt: now + SETUP_CODE_TTL_MS };
    this.data.setupCodes.push(entry);
    this.save();
    return entry;
  }

  // The setup code's entry, if it's current and its school is active.
  setupCodeEntry(code) {
    const c = normaliseCode(code);
    const entry = this.data.setupCodes.find((s) => s.code === c && s.expiresAt > Date.now());
    if (!entry) return null;
    const school = this.getSchool(entry.schoolId);
    return school && school.active ? entry : null;
  }

  isValidSetupCode(code) {
    return !!this.setupCodeEntry(code);
  }

  // ---- Tablets --------------------------------------------------------------

  // One school's tablets, or every tablet when no school is given.
  listTablets(schoolId) {
    return this.data.tablets
      .filter((t) => !schoolId || t.schoolId === schoolId)
      .sort((a, b) => a.number.localeCompare(b.number, undefined, { numeric: true }));
  }

  getTablet(id) {
    return this.data.tablets.find((t) => t.id === id) || null;
  }

  // Enrols a tablet. Re-using a number replaces the old tablet with that
  // number at the same school (e.g. after a factory reset). Returns the
  // tablet's secret token, which is shown to the tablet once; only its hash
  // is kept.
  enrolTablet(setupCode, numberInput) {
    const entry = this.setupCodeEntry(setupCode);
    if (!entry) return { error: 'Setup code not recognised or expired' };
    const number = normaliseTabletNumber(numberInput);
    if (!number) return { error: 'Enter the number on the tablet sticker (letters, numbers or -)' };
    const sameNumber = (t) => t.schoolId === entry.schoolId && t.number === number;
    const replaced = this.data.tablets.find(sameNumber) || null;
    this.data.tablets = this.data.tablets.filter((t) => !sameNumber(t));
    const token = crypto.randomBytes(32).toString('base64url');
    const tablet = { id: newId(), schoolId: entry.schoolId, number, tokenHash: hashToken(token), enrolledAt: Date.now() };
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
    const note = cleanText(input, NOTE_MAX_LENGTH);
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
  // Shared by everyone at the school. Nothing about pupils.

  listLessonSetups(schoolId) {
    return this.data.lessonSetups
      .filter((s) => s.schoolId === schoolId)
      .sort((a, b) => a.title.localeCompare(b.title, 'en-GB', { numeric: true, sensitivity: 'base' }));
  }

  // Saving with the same name as an existing setup replaces it.
  saveLessonSetup(schoolId, { title, allowedDomains } = {}) {
    const name = cleanText(title, 60);
    if (!name) return { error: 'Give the lesson a name first' };
    const domains = normaliseDomainList(allowedDomains);
    if (!domains.length) return { error: 'Choose at least one on-task site first' };
    const mine = this.data.lessonSetups.filter((s) => s.schoolId === schoolId);
    const existing = mine.find((s) => s.title.toLowerCase() === name.toLowerCase());
    if (!existing && mine.length >= MAX_LESSON_SETUPS) {
      return { error: `There are already ${MAX_LESSON_SETUPS} saved setups. Delete one first.` };
    }
    const setup = { id: existing ? existing.id : newId(), schoolId, title: name, allowedDomains: domains, savedAt: Date.now() };
    this.data.lessonSetups = this.data.lessonSetups.filter((s) => s !== existing);
    this.data.lessonSetups.push(setup);
    this.save();
    return { setup, replaced: !!existing };
  }

  deleteLessonSetup(schoolId, id) {
    const setup = this.data.lessonSetups.find((s) => s.id === id && s.schoolId === schoolId) || null;
    if (setup) {
      this.data.lessonSetups = this.data.lessonSetups.filter((s) => s !== setup);
      this.save();
    }
    return setup;
  }
}
