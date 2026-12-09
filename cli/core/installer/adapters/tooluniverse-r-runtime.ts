export const toolUniverseRRuntime = {
  policy: 'tooluniverse-r-4.3.3-noble-x64-v1',
  directory: 'tooluniverse-r',
  lockFilename: 'tooluniverse-r-4.3.3-noble-x64.json',
  lockSha256: 'ab16fe992aab7a24f36b2554941aa4345fb4887c17ee8bca57ef6220e8800c6f',
  version: '4.3.3',
  maxFiles: 16_000,
  maxBytes: 768 * 1024 * 1024,
} as const

export const toolUniverseMonocle3Runtime = {
  ...toolUniverseRRuntime,
  policy: 'tooluniverse-monocle3-r-4.3.3-noble-x64-v1',
  lockFilename: 'tooluniverse-monocle3-r-4.3.3-noble-x64.json',
  lockSha256: '8537c2c4dd6f4bcc17e8500128e72a4e21dfc34f49ac0a1be4a1cbc06265c112',
} as const

export function toolUniverseRRuntimeFor(service: ToolUniverseRService) {
  return service === 'monocle3' ? toolUniverseMonocle3Runtime : toolUniverseRRuntime
}

export const toolUniverseRServices = {
  singler: {
    script: 'singler_annotate.R',
    sourceSha256: '76435b223a1209e95d463924610c44a0620062a5f8fa12d59072ff7c7bcb3e9f',
    installedSha256: '13ce6b1d313b0b4ccefd44e2f209717ba9d01c786188b220fc19458534a60100',
    packages: { Matrix: '1.6.5', SingleR: '2.4.1', celldex: '1.12.0', jsonlite: '1.8.8' },
  },
  monocle3: {
    script: 'monocle3_pseudotime.R',
    sourceSha256: 'a84ac59ef856bfab6a633ef16a4a962f5b246fb967305ef9747f6e8160f4247b',
    installedSha256: 'a84ac59ef856bfab6a633ef16a4a962f5b246fb967305ef9747f6e8160f4247b',
    packages: { Matrix: '1.6.5', monocle3: '1.3.1', batchelor: '1.18.1', jsonlite: '1.8.8' },
  },
  slingshot: {
    script: 'slingshot_trajectory.R',
    sourceSha256: '92f4154b7df6dd0ee762f22a87b97e9d4c739fb08767688ea719db60e67bccbe',
    installedSha256: '92f4154b7df6dd0ee762f22a87b97e9d4c739fb08767688ea719db60e67bccbe',
    packages: { Matrix: '1.6.5', slingshot: '2.10.0', TrajectoryUtils: '1.10.1', jsonlite: '1.8.8' },
  },
} as const

export type ToolUniverseRService = keyof typeof toolUniverseRServices

export function isToolUniverseRService(value: string | undefined): value is ToolUniverseRService {
  return typeof value === 'string' && Object.hasOwn(toolUniverseRServices, value)
}

export function assertToolUniverseRPlatform(): void {
  const header = (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header
  const match = /^(\d+)\.(\d+)(?:\.\d+)?$/.exec(header?.glibcVersionRuntime ?? '')
  const supportedLibc = match !== null && (Number(match[1]) > 2 || Number(match[1]) === 2 && Number(match[2]) >= 39)
  if (process.platform !== 'linux' || process.arch !== 'x64' || !supportedLibc) {
    throw new Error('The reviewed ToolUniverse R runtime requires Linux x86-64 with glibc 2.39 or later and dpkg-deb')
  }
}

export const toolUniverseRLauncher = String.raw`#!/bin/sh
set -eu
runtime=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
export R_HOME="$runtime/usr/lib/R"
export RHOME="$R_HOME"
export R_SHARE_DIR="$runtime/usr/share/R/share"
export R_INCLUDE_DIR="$runtime/usr/share/R/include"
export R_DOC_DIR="$runtime/usr/share/R/doc"
export R_LIBS="$R_HOME/site-library"
export R_LIBS_SITE="$R_HOME/site-library"
export R_LIBS_USER="$R_HOME/site-library"
export LD_LIBRARY_PATH="$R_HOME/lib:$runtime/native"
export OPENBLAS_NUM_THREADS=1
export OMP_NUM_THREADS=1
exec "$R_HOME/bin/Rscript" --vanilla "$@"
`

export function toolUniverseRLauncherFor(service: ToolUniverseRService) {
  if (service !== 'monocle3') return toolUniverseRLauncher
  return toolUniverseRLauncher.replace('exec "$R_HOME/bin/Rscript"', [
    'export PROJ_DATA="$runtime/usr/share/proj"',
    'export GDAL_DATA="$runtime/usr/share/gdal"',
    'export UDUNITS2_XML_PATH="$runtime/usr/share/xml/udunits/udunits2.xml"',
    'exec "$R_HOME/bin/Rscript"',
  ].join('\n'))
}
