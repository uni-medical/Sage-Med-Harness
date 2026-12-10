import {createHash} from 'node:crypto'
import {extname,isAbsolute,join} from 'node:path'

export const toolUniverseDataPreparationRevision = 'tooluniverse-local-data-stdio-v1'
const legacySpecifier='pypi:tooluniverse@1.5.1?entrypoint=tooluniverse'
const legacyTarget='github:mims-harvard/ToolUniverse?mcp=mcp-7d627abe7545'
const resolvedSource='pypi:tooluniverse@1.5.1?entrypoint=tooluniverse-smcp-stdio'
const integrity='sha256:c3879d3c304616045bfbaa2557abcc60897166bfa44f907881debf68152bcc18'
const revision='80b9a9331bdb336319c7c69f365e892aec342691'
const precomputedProgramSha256='251b3e0813963906f092919ec8a1aa9b77d8ec7078c831d5427732e9465d209f'
const celltypistProgramSha256='3a522f0aab3078ed6a96fabb64d94519568cac78c59b986502e0c9ba952ce33a'
const analysisProgramSha256='2d76d9666d12c8048c00848370ec53ad994afd9b343dfd9f0eff31ac167578e0'
const cpuProgramSha256='8ab6e84655e6d6ff93f64fba7fcfd41592682a54918a9ba55658e2978f513763'
const scviProgramSha256='cb47703491aa3dc0aa57b10d3a20ea628d77cf274016ad95c4d9365d1aef05cc'
const monocle3ProgramSha256='79e62b1725cfd6c323222704f6a950a1852f9ec1275950374f05305491362265'
const expertProgramSha256='3f9e607d498cba7c62efb5305272a1904777cbcfb1a48a2ce78bbf351b98d5c6'
const sequenceProgramSha256='8edbbf70928cc6f3f401fb0fe73b4997b4eda5a3878e3125d9646a598582de1c'
const boltzProgramSha256='65f7d661cdeb67da050cd744b314bd2622c220211a86cadc873b07b7216ad16f'
const chrombpnetProgramSha256='3966b45f60cec37501bba4c9ebd2c4701fe451f82590f537042d62177f7aa8c3'
const compassProgramSha256='9941792fde0738dd70ad723ad2b6069fc079c5028b3c9d3822b10f6e6cfdcfc8'
const miloProgramSha256='9fd31bd571cf6c29d141d5fb793c003892507cb2701fea05000dc85267c0841d'
const rProgramSha256='5630641542ed9e0c128eea6a2739cc866ff5445553e6ffa9cc231a149a9845cc'
const toolUniverseRRuntime={
  directory:'tooluniverse-r',
  policy:'tooluniverse-r-4.3.3-noble-x64-v1',
  lockSha256:'ab16fe992aab7a24f36b2554941aa4345fb4887c17ee8bca57ef6220e8800c6f',
}
export const toolUniverseLdscManifestSha256='fb79a701c153b6f6553afb5e72b19b6ee841a94c0662d3e07130baa08022a70f'
const isWinHost=process.platform==='win32'
const linuxCpuTorchWheel={
  filename:'torch-2.15.0+cpu-cp313-cp313-manylinux_2_28_x86_64.whl',bytes:209528982,
  sha256:'0f6f69701b2d38ddc412364dfb92e2e13e74960d33fa3573b4930ced626e81c7',
}
const winCpuTorchWheel={
  filename:'torch-2.15.0+cpu-cp313-cp313-win_amd64.whl',bytes:126626022,
  sha256:'086f79c78c941b428410dc15f898ce2420a4580ae6983ea314692d71ce76c619',
}
export const toolUniverseCpuTorchWheel=isWinHost?winCpuTorchWheel:linuxCpuTorchWheel
const linuxCompassCpuTorchWheel={filename:'torch-2.10.0+cpu-cp313-cp313-manylinux_2_28_x86_64.whl',bytes:188942509,sha256:'8d316e5bf121f1eab1147e49ad0511a9d92e4c45cc357d1ab0bee440da71a095'}
const winCompassCpuTorchWheel={filename:'torch-2.10.0+cpu-cp313-cp313-win_amd64.whl',bytes:113670411,sha256:'b719da5af01b59126ac13eefd6ba3dd12d002dc0e8e79b8b365e55267a8189d3'}
const compassCpuTorchWheel=isWinHost?winCompassCpuTorchWheel:linuxCompassCpuTorchWheel
const linuxChrombpnetTensorflowWheel={
  filename:'tensorflow_cpu-2.22.0-cp313-cp313-manylinux_2_27_x86_64.whl',bytes:294040774,
  sha256:'654dc27809ec0c2e40c3e932919b273ca81e4f764e298e75ccdf7d391df2b67b',
}
const winChrombpnetTensorflowWheel={
  filename:'tensorflow_cpu-2.22.0-cp313-cp313-win_amd64.whl',bytes:375147895,
  sha256:'80b00e70a05bb9f587fbaa7d874686e139f30f02373ed49e9de603e5c9ea894b',
}
const chrombpnetTensorflowWheel=isWinHost?winChrombpnetTensorflowWheel:linuxChrombpnetTensorflowWheel
const chrombpnetKerasWheel={
  filename:'keras-3.16.0-py3-none-any.whl',bytes:1730660,
  sha256:'f79877ec97dd8c654dd1ac35f8ed4fa28f0bd35997789ee34d16543457089f88',
}
const boltzTorchWheel={
  filename:'torch-2.15.0+cpu-cp312-cp312-manylinux_2_28_x86_64.whl',bytes:209530490,
  sha256:'0955c7e3446326293f48af18fad67872fa31dee5a36a87690eb9e5be8b465be3',
}
const boltzTorchWin312Wheel={
  filename:'torch-2.15.0+cpu-cp312-cp312-win_amd64.whl',bytes:126627285,
  sha256:'5af9fb357790db09e62484b12032304f046c22c4b1895ca88c4cf5987ea369ca',
}
const boltzTorchWin311Wheel={
  filename:'torch-2.15.0+cpu-cp311-cp311-win_amd64.whl',bytes:126609420,
  sha256:'773a685c0210c9c29e0ff4b6bc7f5ff98d3f7fa5853d62770c83babd75adf8c4',
}
export const toolUniverseBoltzEngine={
  directory:'boltz-engine',
  packageName:'boltz',
  version:'2.2.1',
  launcherSha256:'db703071a5faf8c4e859538745ce74cfc815f745d84a20d87717c790fc358dc8',
  winLauncherSha256:'72c7931d2cef6fe739c22d5a00211e1628ecd708c134ee1bff32a6dfd2da030b',
  moduleSha256:'b5ded4dac1552af2e079c335d56e64ea580b4d5ca0202a9542385ce3e318c3b3',
  wheel:{
    filename:'boltz-2.2.1-py3-none-any.whl',
    sha256:'b8c62bbdede1922931d9203118f62c858f11aa699bf91fd4c05a5ed6a6d8b4fc',
  },
  torch:boltzTorchWheel,
  winTorchWheels:{'3.12':boltzTorchWin312Wheel,'3.11':boltzTorchWin311Wheel},
  requirements:['antlr4-python3-runtime==4.9.3','fairscale==0.4.13','modelcif==1.2','numpy==1.26.4','torch==2.15.0+cpu'],
  sourceBuilds:[
    {filename:'antlr4-python3-runtime-4.9.3.tar.gz',sha256:'f224469b4168294902bb1efa80a8bf7855f24c99aef99cbefc1bcd3cce77881b',
      wheel:/^antlr4_python3_runtime-4\.9\.3-(?:py3|py2\.py3)-none-any\.whl$/},
    {filename:'fairscale-0.4.13.tar.gz',sha256:'1b797825c427f5dba92253fd0d8daa574e8bd651a2423497775fab1b30cfb768',
      wheel:/^fairscale-0\.4\.13-(?:py3|py2\.py3)-none-any\.whl$/},
    {filename:'modelcif-1.2.tar.gz',sha256:'517d2a7be67c96fd56dcc3b50cf7bb0b130958c325653d9925f9a5dbfe151d78',
      wheel:/^modelcif-1\.2-(?:py3|py2\.py3)-none-any\.whl$/},
  ],
}
export const toolUniverseStreamedWheels=[
  linuxCpuTorchWheel,winCpuTorchWheel,
  linuxCompassCpuTorchWheel,winCompassCpuTorchWheel,
  linuxChrombpnetTensorflowWheel,winChrombpnetTensorflowWheel,
  boltzTorchWheel,boltzTorchWin312Wheel,boltzTorchWin311Wheel,
]
export const chrombpnetModelPath='CHROMBPNET_MODEL_PATH'
export function validChrombpnetModelPath(value) {
  if(typeof value!=='string')return false
  const path=value.trim()
  return isAbsolute(path) && extname(path)==='.keras'
}
const compassWheels=isWinHost?[
  winCompassCpuTorchWheel,
  {filename:'torchvision-0.25.0+cpu-cp313-cp313-win_amd64.whl',bytes:4322022,sha256:'783c8fc580bbfc159bff52f4f72cdd538e42b32956e70dffa42b940db114e151'},
  {filename:'torchaudio-2.10.0+cpu-cp313-cp313-win_amd64.whl',bytes:473216,sha256:'ef9a3bc9c0dcbb766775f60bb4e1f5dc02801db0367bc45a6c76e98e041968af'},
  {filename:'immuno_compass-2.5.3-py3-none-any.whl',bytes:4346326,sha256:'b998b000b1a8551a711e53aba7e8d9003fd14b676a7712405e80c74b505a0ab8'},
]:[
  linuxCompassCpuTorchWheel,
  {filename:'torchvision-0.25.0+cpu-cp313-cp313-manylinux_2_28_x86_64.whl',bytes:1927490,sha256:'90eec299e1f82cfaf080ccb789df3838cb9a54b57e2ebe33852cd392c692de5c'},
  {filename:'torchaudio-2.10.0+cpu-cp313-cp313-manylinux_2_28_x86_64.whl',bytes:414356,sha256:'9b07ad143c5d7727a48aa6923991b8d7a06a6b3c78dedee6a1aa46ff16ad3db2'},
  {filename:'immuno_compass-2.5.3-py3-none-any.whl',bytes:4346326,sha256:'b998b000b1a8551a711e53aba7e8d9003fd14b676a7712405e80c74b505a0ab8'},
]
const tangramWheel={
  filename:'tangram_sc-1.0.4-py3-none-any.whl',
  sha256:'12c1fa121d0ad237465fdad544d5cbe611ad411b5ca89218c6bb68da0723d60c',
}
const scviWheel={
  filename:'scvi_tools-1.5.3-py3-none-any.whl',
  sha256:'588db6fadaa61f790bc650cbc79fdd8b860f0993ba409de96bb2a53a0451820e',
}
const scanviPyroWheel={
  filename:'pyro_ppl-1.9.2-py3-none-any.whl',
  sha256:'4fa9a96e1af113a8b2bdf5d54299f6a86b05aa6f1be1761f520a7114c186902a',
}
const cell2locationPyroWheel={
  filename:'pyro_ppl-1.9.1-py3-none-any.whl',
  sha256:'91fb2c8740d9d3bd548180ac5ecfa04552ed8c471a1ab66870180663b8f09852',
}
const cell2locationOpenCvWheel=isWinHost?{
  filename:'opencv_python_headless-5.1.0.95-cp37-abi3-win_amd64.whl',
  sha256:'2fd11ce2e88feb28869ad5762a31546ce0062e7c55c130c425ccd3918a19e4fa',
}:{
  filename:'opencv_python_headless-5.1.0.95-cp37-abi3-manylinux_2_28_x86_64.whl',
  sha256:'7d387d4a64abe0c737440d38b5a90822f9bbcc10c8ce06a35904d6ecf7a2fb30',
}
const docrepSource={
  name:'docrep-0.3.2.tar.gz',
  integrity:'sha256:ed8a17e201abd829ef8da78a0b6f4d51fb99a4cbd0554adbed3309297f964314',
  wheelFiles:['docrep-0.3.2-py3-none-any.whl','docrep-0.3.2-py2.py3-none-any.whl'],
}
const cell2locationSource={
  name:'cell2location-0.1.5.tar.gz',
  integrity:'sha256:b2e917bdabab3a35e25da43a23c762c840bf2333b79ada85d0f6d54fb70cc819',
  sourceEdit:'cell2location-headless-opencv-v1',
  wheelFiles:['cell2location-0.1.5-py3-none-any.whl'],
}
const toolUniverseMonocle3Runtime={
  ...toolUniverseRRuntime,
  policy:'tooluniverse-monocle3-r-4.3.3-noble-x64-v1',
  lockSha256:'8537c2c4dd6f4bcc17e8500128e72a4e21dfc34f49ac0a1be4a1cbc06265c112',
}
export function toolUniverseRRuntimeFor(service) {
  return service==='monocle3'?toolUniverseMonocle3Runtime:toolUniverseRRuntime
}

const miloWheels=[
  {filename:'pertpy-1.5.2-py3-none-any.whl',sha256:'cbb2df229eeb4264879cf271ff5e3c881bb3d9baeaf1a05d3a3be82a8ea34a51'},
  {filename:'pydeseq2-0.7.0-py3-none-any.whl',sha256:'e14198de30173940f0cf2048cdf06f2d917f7b3e151fa214b4385ae3f8d40f39'},
  {filename:'scanpy-1.13.0-py3-none-any.whl',sha256:'1a93f9d2136f1441ae5dfd3fcdbc3d809f6f15cc6581ab7863cd17c5c4cdd22d'},
]

export const toolUniverseExpertPort='TOOLUNIVERSE_EXPERT_PORT'
export function validToolUniverseExpertPort(value) {
  const port=typeof value==='string'?value.trim():''
  return /^[1-9][0-9]{0,4}$/.test(port)&&Number(port)<=65535
}

const routes=[
  {
    id:'depmap',tools:['compute_depmap24q2_gene_correlations'],directories:['DEPMAP_DATA_PATH'],
    module:'tooluniverse/remote/depmap_24q2/depmap_24q2_mcp_tool.py',
    sha256:'6f58e135494420e48d268fc721d41d2564556b0a56186387d57fb3279df0b792',
    requirements:['fastmcp==3.4.13','h5py==3.16.0','mcp==1.30.0'],
  },
  {
    id:'transcriptformer',tools:['run_transcriptformer_embedding_retrieval'],directories:['TRANSCRIPTFORMER_DATA_PATH'],
    module:'tooluniverse/remote/transcriptformer/transcriptformer_tool.py',
    sha256:'be882b65139243fe89549ad6db6ece00e44fcefbacd15c0fc5fbce1e2f365e4b',
    requirements:['fastmcp==3.4.13','mcp==1.30.0'],
  },
  {
    id:'celltypist',tools:['run_celltypist_annotate'],
    directories:['CELLTYPIST_SAFE_MODEL_DIR','TOOLUNIVERSE_REMOTE_DATA_ROOT'],
    optionalEnvironment:['TOOLUNIVERSE_CELLTYPIST_MODELS'],
    module:'tooluniverse/remote/celltypist/celltypist_tool.py',
    sha256:'17f7a64a76a0748daeab5c3a949d31b0fc72428634bfcc3ee5eb67ec4222192a',
    requirements:['celltypist==1.7.1','mcp==1.30.0','scanpy==1.11.5','scikit-learn==1.8.0'],
  },
  {
    id:'ldsc',tools:['run_ldsc_heritability','run_ldsc_genetic_correlation'],
    directories:['LDSC_REF_DIR','TOOLUNIVERSE_REMOTE_DATA_ROOT'],
    module:'tooluniverse/remote/ldsc/ldsc_tool.py',
    sha256:'42c2972b27e6725a27d9dca2a3b19c0bdb944eb5c32ca541a3f7a1a5d975bb3f',
    requirements:['bitarray==3.8.0','mcp==1.30.0'],
  },
  {
    id:'macs3',tools:['run_macs3_callpeak'],
    directories:['TOOLUNIVERSE_REMOTE_DATA_ROOT'],
    module:'tooluniverse/remote/macs3/macs3_tool.py',
    sha256:'a3f2638e7882e63163e08ceccce5814a09f912aa077f0c1ce83d6d546b6cbc14',
    requirements:[
      'cykhash==2.0.1','hmmlearn==0.3.3','macs3==3.0.4','mcp==1.30.0',
      'numpy==2.5.5','scikit-learn==1.8.0','scipy==1.18.1',
    ],
  },
  {
    id:'pinnacle',tools:['run_pinnacle_ppi_retrieval'],directories:['PINNACLE_DATA_PATH'],
    module:'tooluniverse/remote/pinnacle/pinnacle_tool.py',
    sha256:'671e5087970f1e7480557133e5400bafbb86b5b7c9dcbfc5c1e2201ad0357a5e',
    requirements:['fastmcp==3.4.13','mcp==1.30.0','torch==2.15.0'],
    wheels:[toolUniverseCpuTorchWheel],
  },
  {
    id:'tangram',tools:['run_tangram_deconvolution'],directories:['TOOLUNIVERSE_REMOTE_DATA_ROOT'],
    module:'tooluniverse/remote/tangram/tangram_tool.py',
    sha256:'06770a87fef9ca0b9f89bb0fefa929965b34301702bae77e765bd6f244c067b9',
    requirements:['mcp==1.30.0','scanpy==1.11.5','tangram-sc==1.0.4','torch==2.15.0'],
    wheels:[toolUniverseCpuTorchWheel,tangramWheel],
  },
  {
    id:'scanvi',tools:['run_scanvi_annotate'],directories:['TOOLUNIVERSE_REMOTE_DATA_ROOT'],
    module:'tooluniverse/remote/scanvi/scanvi_tool.py',
    sha256:'f4b65ea03c1f81b5ecf467ce5ed2be26abd1b56cb0b0ed10f3b42925b27ce75d',
    requirements:['docrep==0.3.2','mcp==1.30.0','pyro-ppl==1.9.2','scanpy==1.11.5','scvi-tools==1.5.3','torch==2.15.0'],
    wheels:[toolUniverseCpuTorchWheel,scviWheel,scanviPyroWheel],
    sourceBuilds:[docrepSource],
  },
  {
    id:'cell2location',tools:['run_cell2location_deconvolution'],directories:['TOOLUNIVERSE_REMOTE_DATA_ROOT'],
    module:'tooluniverse/remote/cell2location/cell2location_tool.py',
    sha256:'064fc864fdce30e452287228fc24cae8d0f612bf4dce91bbd90b0a453c45a49c',
    requirements:[
      'cell2location==0.1.5','docrep==0.3.2','mcp==1.30.0',
      'pyro-ppl==1.9.1','scanpy==1.11.5','scvi-tools==1.5.3','torch==2.15.0',
    ],
    wheels:[toolUniverseCpuTorchWheel,scviWheel,cell2locationPyroWheel,cell2locationOpenCvWheel],
    sourceBuilds:[docrepSource,cell2locationSource],
  },
  {
    id:'singler',tools:['run_singler_annotate'],directories:['TOOLUNIVERSE_REMOTE_DATA_ROOT'],
    module:'tooluniverse/remote/singler/singler_tool.py',
    sha256:'4febdefad766db4e7b4ab6f5146c9a07f805cf37ab802f7c57f4d68d9721efc3',
    requirements:['mcp==1.30.0','scanpy==1.11.5'],rRuntime:true,
  },
  {
    id:'boltz',tools:['boltz2_docking'],directories:[],
    module:'tooluniverse/boltz_tool.py',
    sha256:'114f328366f1224ce5bcd4a2e9812748bd7be9378a5fbe3d264c495423dd1bce',
    requirements:['mcp==1.30.0'],toolCallTimeoutMs:1_220_000,
  },
  {
    id:'chrombpnet',tools:['run_chrombpnet_predict','run_chrombpnet_variant_effect'],directories:[],
    module:'tooluniverse/remote/chrombpnet/chrombpnet_tool.py',
    sha256:'33d354a37e0569ae383d03225f49931ca72f2c47f41b5de5db4a74f327725a94',
    requiredSettings:[chrombpnetModelPath],
    requirements:['keras==3.16.0','mcp==1.30.0','tensorflow-cpu==2.22.0'],
    wheels:[chrombpnetTensorflowWheel,chrombpnetKerasWheel],
  },
  {
    id:'enformer',tools:['run_enformer_predict','run_enformer_variant_effect'],directories:['ENFORMER_MODEL_DIR'],
    toolCallTimeoutMs:300_000,
    module:'tooluniverse/remote/enformer/enformer_tool.py',
    sha256:'9acfe42fbba6708bda6bcc5918a56fd8d78ebaf76c539a1b20790cde53310ef4',
    requirements:['enformer-pytorch==0.8.12','mcp==1.30.0','safetensors==0.8.0','torch==2.15.0','transformers==4.56.2'],
    wheels:[toolUniverseCpuTorchWheel,{filename:'enformer_pytorch-0.8.12-py3-none-any.whl',bytes:101713,sha256:'6d939dc58ca301b546c2036f053e8f047edd4a75fb4053ea9645c92cc445aea1'}],
  },
  {
    id:'borzoi',tools:['run_borzoi_predict','run_borzoi_variant_effect'],directories:['BORZOI_MODEL_DIR'],
    toolCallTimeoutMs:300_000,
    module:'tooluniverse/remote/borzoi/borzoi_tool.py',
    sha256:'3c52aa59c24d3553639a0bcbea9c608dacd38a82c6646a8cf5da513ba18ddae5',
    requirements:['borzoi-pytorch==0.5.1','intervaltree==3.1.0','mcp==1.30.0','safetensors==0.8.0','torch==2.15.0','transformers==4.57.6'],
    wheels:[toolUniverseCpuTorchWheel,{filename:'borzoi_pytorch-0.5.1-py3-none-any.whl',bytes:201720,sha256:'a7ed251e013e1eed320a3998ddb6484e7aab7fdf81d52755ad880ae7da0f26fa'}],
    sourceBuilds:[{name:'intervaltree-3.1.0.tar.gz',
      integrity:'sha256:902b1b88936918f9b2a19e0e5eb7ccb430ae45cde4f39ea4b36932920d33952d',
      wheelFiles:['intervaltree-3.1.0-py3-none-any.whl','intervaltree-3.1.0-py2.py3-none-any.whl']}],
  },
  {
    id:'compass',tools:['run_compass_prediction'],directories:['COMPASS_SAFE_MODEL_DIR','TOOLUNIVERSE_REMOTE_DATA_ROOT'],
    module:'tooluniverse/remote/immune_compass/compass_tool.py',
    sha256:'3fc7894cb2aa2c1fe5db44f325a7b230e61dbf2c51a58d2149d684b4053dc1f7',
    requirements:['fastmcp==3.4.13','immuno-compass==2.5.3','mcp==1.30.0','safetensors==0.8.0','torch==2.10.0','torchaudio==2.10.0','torchvision==0.25.0'],
    wheels:compassWheels,
  },
  {
    id:'milo',tools:['run_milo_differential_abundance'],directories:['TOOLUNIVERSE_REMOTE_DATA_ROOT'],toolCallTimeoutMs:300_000,
    module:'tooluniverse/remote/milo/milo_tool.py',
    sha256:'4f101d15ef3e2cba9a688b0f4465471959970998ea0e11de79d2e43c08927d99',
    requirements:['blitzgsea==1.3.54','mcp==1.30.0','pertpy==1.5.2','pydeseq2==0.7.0','scanpy==1.13.0'],
    wheels:miloWheels,
    sourceBuilds:[{name:'blitzgsea-1.3.54.tar.gz',
      integrity:'sha256:7c60fb22c2d761b1e18f4358260d5d1fa18f2e2b74ebd5601796e93ceb85b1e4',
      wheelFiles:['blitzgsea-1.3.54-py3-none-any.whl']}],
  },
  {
    id:'expert',tools:['consult_human_expert'],directories:[],requiredSettings:[toolUniverseExpertPort],
    module:'tooluniverse/remote/expert_feedback/human_expert_mcp_tools.py',
    sha256:'ff4e8948ab8c86b771b58ca85886fa2427b3f245421a7c766593ceda5e614064',
    requirements:['flask==3.1.3','mcp==1.30.0','werkzeug==3.1.9'],toolCallTimeoutMs:3_660_000,
  },
  {
    id:'monocle3',tools:['run_monocle3_pseudotime'],directories:['TOOLUNIVERSE_REMOTE_DATA_ROOT'],
    module:'tooluniverse/remote/monocle3/monocle3_tool.py',
    sha256:'251c5935e30947c5fe93776e8e6c78f7c337220cdf96ad1c36592840d5b6a9be',
    requirements:['mcp==1.30.0','scanpy==1.11.5'],rRuntime:true,
  },
  {
    id:'slingshot',tools:['run_slingshot_trajectory'],directories:['TOOLUNIVERSE_REMOTE_DATA_ROOT'],
    module:'tooluniverse/remote/slingshot/slingshot_tool.py',
    sha256:'2df552e4eb3013a79ccb51b1eb1d595e50af0b7c405c60336e57e7879acc826e',
    requirements:['mcp==1.30.0','scanpy==1.11.5'],rRuntime:true,
  },
].map(route=>({
  ...route,
  environment:[...route.directories,...(route.requiredSettings??[]),...(route.optionalEnvironment??[])].sort(),
  requiredEnvironment:[...route.directories,...(route.requiredSettings??[])].sort(),
  target:'github:mims-harvard/tooluniverse?mcp=mcp-'+route.id,
  serverName:'tooluniverse-'+route.id,
}))

export function toolUniverseDataPlanTarget(plan) {
  return routes.find(route=>[route.target,route.target+'#'+revision].includes(plan?.requestedSource)
    || route.serverName===plan?.details?.serverName)
}

function matchesArtifact(plan) {
  const d=plan?.details
  return plan?.type==='mcp' && d?.providerKind==='pypi' && d.transport==='stdio'
    && d.packageName==='tooluniverse' && d.version==='1.5.1' && d.integrity===integrity
}

export function reviewedToolUniverseDataPlan(plan) {
  if(!matchesArtifact(plan))return undefined
  const route=toolUniverseDataPlanTarget(plan), d=plan.details
  if(!route || plan.verification!=='catalog-reviewed' || plan.requiresAllowUnreviewed!==false
    || ![route.target,route.target+'#'+revision].includes(plan.requestedSource) || plan.resolvedSource!==resolvedSource || plan.revision!==revision
    || d.entrypoint!=='tooluniverse-smcp-stdio' || d.serverName!==route.serverName || d.selectionAdapter!==undefined
    || d.runtimeDirectory!==undefined || !Array.isArray(d.args) || d.args.length!==0
    || !route.tools.includes(d.expectedTool) || (d.catalogMcpTool??d.expectedTool)!==d.expectedTool
    || JSON.stringify(d.pythonRequirements)!==JSON.stringify(route.requirements)
    || JSON.stringify(d.envRefs??[])!==JSON.stringify(route.environment)
    || JSON.stringify(d.requiredEnvRefs??[])!==JSON.stringify(route.requiredEnvironment))return undefined
  return route
}

export function isLegacyToolUniverseDataPlan(plan) {
  if(!matchesArtifact(plan))return false
  const d=plan.details
  return plan.verification==='provider-metadata' && plan.requiresAllowUnreviewed===true
    && [legacySpecifier,legacyTarget].includes(plan.requestedSource) && plan.resolvedSource===legacySpecifier
    && d.entrypoint==='tooluniverse' && d.serverName==='tooluniverse-7d627abe'
    && d.selectionAdapter==='tooluniverse-structured-config-v1' && d.launchEntrypoint==='tooluniverse-smcp-stdio'
    && routes.some(route=>route.tools.includes(d.selectedTool)) && d.selectedTool===d.expectedTool
    && typeof d.runtimeDirectory==='string' && isAbsolute(d.runtimeDirectory)
    && d.selectionFile===join(d.runtimeDirectory,'selected-tools.txt')
    && JSON.stringify(d.args)===JSON.stringify(['--tools-file',d.selectionFile])
}

export function matchesToolUniverseDataMarketPlan(plan, selectedSource, archivedSource, name) {
  const route=reviewedToolUniverseDataPlan(plan)
  return route!==undefined && (archivedSource===legacySpecifier || archivedSource===`${resolvedSource}&serverName=${route.serverName}`) && selectedSource===route.target && name===plan.details.expectedTool
}

export function matchesToolUniverseDataLaunch(args, route) {
  const programSha256=route.id==='boltz' ? boltzProgramSha256 : route.id==='celltypist' ? celltypistProgramSha256
    : ['ldsc','macs3'].includes(route.id) ? analysisProgramSha256
      : ['pinnacle','tangram'].includes(route.id) ? cpuProgramSha256
        : ['scanvi','cell2location'].includes(route.id) ? scviProgramSha256
          : route.id==='expert' ? expertProgramSha256
            : route.id==='monocle3' ? monocle3ProgramSha256
              : route.id==='milo' ? miloProgramSha256
                : route.id==='compass' ? compassProgramSha256
                  : ['enformer','borzoi'].includes(route.id) ? sequenceProgramSha256
                    : route.id==='chrombpnet' ? chrombpnetProgramSha256
                      : ['singler','slingshot'].includes(route.id) ? rProgramSha256 : precomputedProgramSha256
  return Array.isArray(args) && args.length===7 && args[0]==='-B' && args[1]==='-I' && args[2]==='-X'
    && args[3]==='utf8' && args[4]==='-c' && typeof args[5]==='string'
    && createHash('sha256').update(args[5]).digest('hex')===programSha256 && args[6]===route.id
}
