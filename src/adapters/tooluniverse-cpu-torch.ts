import { toolUniverseCompassWheels } from './tooluniverse-compass.js'
import { toolUniverseSequenceModels } from './tooluniverse-sequence-models.js'
import { toolUniverseCell2locationOpenCvWheel, toolUniverseCell2locationPyroWheel, toolUniverseScanviPyroWheel, toolUniverseScviWheel } from './tooluniverse-scvi-runtime.js'

export const toolUniverseCpuTorch = {
  version: '2.15.0+cpu',
  revision: 'd0f2af8b66b20da4baa50644c0cd3f887a2eae2e',
  filename: 'torch-2.15.0+cpu-cp313-cp313-manylinux_2_28_x86_64.whl',
  url: 'https://download-r2.pytorch.org/whl/cpu/torch-2.15.0%2Bcpu-cp313-cp313-manylinux_2_28_x86_64.whl',
  integrity: 'sha256:0f6f69701b2d38ddc412364dfb92e2e13e74960d33fa3573b4930ced626e81c7',
  bytes: 209528982,
} as const

const tangramWheel = {
  revision: 'd537ff936a1a26445a0f196c714d100d10e3e5ea',
  filename: 'tangram_sc-1.0.4-py3-none-any.whl',
  url: 'https://files.pythonhosted.org/packages/a7/e6/92b364b9eeeb547735b72a7c1b8312eca4937865882614835a74779fdbd5/tangram_sc-1.0.4-py3-none-any.whl',
  integrity: 'sha256:12c1fa121d0ad237465fdad544d5cbe611ad411b5ca89218c6bb68da0723d60c',
  bytes: 31320,
} as const

export function toolUniverseCpuWheels(route: string | undefined) {
  if (route === 'compass') return toolUniverseCompassWheels
  if (route === 'pinnacle') return [toolUniverseCpuTorch]
  if (route === 'tangram') return [toolUniverseCpuTorch, tangramWheel]
  if (route === 'scanvi') return [toolUniverseCpuTorch, toolUniverseScviWheel, toolUniverseScanviPyroWheel]
  if (route === 'cell2location') return [toolUniverseCpuTorch, toolUniverseScviWheel, toolUniverseCell2locationPyroWheel, toolUniverseCell2locationOpenCvWheel]
  const sequence = toolUniverseSequenceModels.find(model => model.id === route)
  return sequence === undefined ? [] : [toolUniverseCpuTorch, sequence.engine.wheel]
}
