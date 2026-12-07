// Single source of truth for "where things are on disk relative to
// the project root" — every other file imports from here instead of
// computing its own path.join(__dirname, '..', ...) chain.
//
// Why this exists: TypeScript compiles src/**/*.ts into dist/src/**/*.js
// (see tsconfig.json — rootDir is the project root, so dist mirrors
// the source tree exactly, just one level deeper). Views, public
// assets, config/, and data/ are plain files that are NOT compiled —
// they stay exactly where they are in src/views, src/public, config/,
// data/. That means every compiled file needs one MORE ".." than the
// original JS did to climb back out to the project root. Getting that
// off-by-one wrong in a dozen different files is exactly the kind of
// bug that only shows up at runtime (a 404 on every static asset, or
// "no such view"), so it's computed once here, from this file's own
// fixed location, and re-exported.

import path from 'path';

// This file lives at <root>/src/paths.ts, which compiles to
// <root>/dist/src/paths.js. At runtime __dirname is therefore
// <root>/dist/src, so two levels up is the project root.
export const PROJECT_ROOT = path.join(__dirname, '..', '..');

export const VIEWS_DIR = path.join(PROJECT_ROOT, 'src', 'views');
export const PUBLIC_DIR = path.join(PROJECT_ROOT, 'src', 'public');
export const CONFIG_DIR = path.join(PROJECT_ROOT, 'config');
export const DATA_DIR = path.join(PROJECT_ROOT, 'data');
