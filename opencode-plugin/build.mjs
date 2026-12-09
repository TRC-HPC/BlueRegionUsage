/**
 * Build script: transpile file by file with Babel (aligned with the opentui runtime's transpile config for source plugins)
 * - src/shared.ts / src/server.ts → preset-typescript strips types, keeping ESM imports
 * - src/tui.tsx → additionally goes through babel-preset-solid (moduleName @opentui/solid, generate universal)
 * The artifacts keep the bare solid-js / @opentui/solid imports, which the TUI host rewrites to built-in modules at runtime.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { transformAsync } from "@babel/core"
import solidPreset from "babel-preset-solid"
import tsPreset from "@babel/preset-typescript"

const srcDir = "src"
const outDir = "dist"
const entries = ["shared.ts", "server.ts", "tui.tsx"]

const solidPresetOptions = {
  moduleName: "@opentui/solid",
  generate: "universal",
}

await mkdir(outDir, { recursive: true })
for (const file of entries) {
  const code = await readFile(join(srcDir, file), "utf8")
  const isTsx = file.endsWith(".tsx")
  const isTs = file.endsWith(".ts")
  const presets = []
  if (isTsx) presets.push([solidPreset, solidPresetOptions])
  if (isTsx || isTs) presets.push([tsPreset, { isTSX: isTsx, allExtensions: true }])
  const result = await transformAsync(code, {
    filename: file,
    configFile: false,
    babelrc: false,
    presets,
    sourceType: "module",
  })
  if (!result?.code) throw new Error(`transform failed: ${file}`)
  const outName = basename(file).replace(/\.tsx?$/, "") + ".js"
  await writeFile(join(outDir, outName), result.code)
  console.log(`built ${outName} (${result.code.length} bytes)`)
}
