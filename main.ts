// Barito Perp Compass — submission entrypoint.
//
// The trading process itself runs elsewhere and continuously maintains
// its identity document. This small program has one narrow job at
// packaging time: place a copy of that document where the evaluator
// expects to find it, and fail loudly if the copy cannot be made.
//
// Locations are configurable through the environment so the same code
// works inside the evaluation container and in a local smoke test.

import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/** Name of the identity document produced by the trading process. */
const IDENTITY_FILENAME = "PREDICTED.json";

/** Environment variable that points at the trading process folder. */
const BOT_DIR_VARIABLE = "MAKEFUN_BOT_DIR";

/** Environment variable that points at the destination folder. */
const OUTPUT_DIR_VARIABLE = "MAKEFUN_OUTPUT_DIR";

/** Fallback locations used when the environment says nothing. */
const DEFAULT_BOT_DIR = "/bot";
const DEFAULT_OUTPUT_DIR = "/output";

/**
 * Read one directory setting, treating blank values as unset so a
 * stray empty variable never turns into a confusing relative path.
 */
function directoryFromEnvironment(variable: string, fallback: string): string {
  const configured = process.env[variable];
  if (configured === undefined) {
    return fallback;
  }
  const trimmed = configured.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}

/**
 * Copy the identity document into the output folder, creating that
 * folder first when it does not exist yet. Any problem is raised to
 * the caller instead of being swallowed.
 */
function publishIdentityDocument(): void {
  const botDirectory = directoryFromEnvironment(
    BOT_DIR_VARIABLE,
    DEFAULT_BOT_DIR,
  );
  const outputDirectory = directoryFromEnvironment(
    OUTPUT_DIR_VARIABLE,
    DEFAULT_OUTPUT_DIR,
  );

  const sourcePath = join(botDirectory, IDENTITY_FILENAME);
  const destinationPath = join(outputDirectory, IDENTITY_FILENAME);

  if (!existsSync(sourcePath)) {
    throw new Error(
      `identity document not found at ${sourcePath}; ` +
        `check ${BOT_DIR_VARIABLE} points at the bot folder`,
    );
  }

  mkdirSync(outputDirectory, { recursive: true });
  copyFileSync(sourcePath, destinationPath);
  console.log(`copied ${IDENTITY_FILENAME} to ${destinationPath}`);
}

/**
 * Entry point: run the copy, and translate any failure into a clear
 * message on stderr plus a non-zero exit code for the harness.
 */
function main(): void {
  try {
    publishIdentityDocument();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`failed to publish ${IDENTITY_FILENAME}: ${detail}`);
    process.exit(1);
  }
}

main();
