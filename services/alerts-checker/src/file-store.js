// Keeps the checker's state in a JSON file (home device or server).
import fs from "node:fs";
import path from "node:path";

export function fileStore(file, log = console) {
  return {
    async load() {
      try { return JSON.parse(fs.readFileSync(file, "utf8")); }
      catch (error) { if (error.code !== "ENOENT") log.warn(`state file unreadable, starting fresh: ${error.message}`); return null; }
    },
    async save(state) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temp = `${file}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(state, null, 1));
      fs.renameSync(temp, file);
    }
  };
}

export function memoryStore(initial = null) {
  let saved = initial ? JSON.parse(JSON.stringify(initial)) : null;
  return { async load() { return saved ? JSON.parse(JSON.stringify(saved)) : null; }, async save(state) { saved = JSON.parse(JSON.stringify(state)); }, get value() { return saved; } };
}
