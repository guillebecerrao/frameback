// Tests never touch the user's real ~/.frameback (paired devices, BL-065): every test process, and every child process
// it spawns (env is inherited), gets a fresh temporary FRAMEBACK_HOME unless a test sets its own.
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FRAMEBACK_HOME = mkdtempSync(path.join(os.tmpdir(), "frameback-home-"));
