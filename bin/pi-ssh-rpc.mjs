#!/usr/bin/env node
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const distEntry = resolve(__dirname, "..", "dist", "cli.js");
const srcEntry = resolve(__dirname, "..", "src", "cli.ts");
const entry = existsSync(distEntry) ? distEntry : srcEntry;

const mod = await import(pathToFileURL(entry).href);
await mod.main(process.argv.slice(2));
