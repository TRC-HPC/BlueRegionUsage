/**
 * 构建脚本：Babel 逐文件转译（对齐 opentui 运行时对源码插件的转译配置）
 * - src/shared.ts / src/server.ts → preset-typescript 剥离类型，保留 ESM import
 * - src/tui.tsx → 额外经 babel-preset-solid（moduleName @opentui/solid，generate universal）
 * 产物保留 solid-js / @opentui/solid 裸导入，由 TUI 宿主在运行时重写为内置模块。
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
