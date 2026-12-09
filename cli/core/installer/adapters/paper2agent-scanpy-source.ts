// LOCKED: false
/** 数据：此前逐字节核对的固定包装与科学来源；不保存安装、公开性、审核或业务通过状态。 */
export const PAPER2AGENT_SCANPY = {
  repository: 'scverse/scanpy', revision: 'ff2133115f639fccce9633aa7f5309c36a0972e7',
  wrapperRepository: 'uni-medical/awesome-dsh-med-plugin', wrapperRevision: '98e3cb6efbde553cb61e2508f64b8891e543173a',
  directory: 'capabilities/paper2agent-scanpy', package: 'dsh-med-paper2agent-scanpy', version: '0.1.0a1',
  command: 'paper2agent-scanpy', target: 'dsh_med_paper2agent_scanpy.server:main',
  manifestSha256: 'f8644e2cb3aeaf71876aab83e41a1ffa2d5667dea2e7b75fc34079bd11eb1aa4',
  scientificWheelSha256: '9d0a805e6307c6b809a4c1f426665727221120fd779e898673d358d208c6dd2d',
  wrapperWheelSha256: '4741619f80697689480c1ff5ebccb91cd35153ab9a85ff2cf4a44616c588862d',
  moduleSha256: 'fc80229803fbbe19e6a18aafc8af0b5a84a96715a57b0fc99595faa646e6874b',
  bundleDigest: '3fbaa8633b49de0a6a1efbee1e14fed20afcdf16158d4a9038ac41d045209e11',
  scientificLicenseSha256: 'fb02749e4f251401f2c4023b7a30e71f40a21e138b87025036f74c980cfa63b2',
  locators: {
    scanpy_cluster_cells: ['src/scanpy/neighbors/__init__.py', 'scanpy.pp.neighbors'],
    scanpy_embed_umap: ['src/scanpy/tools/_umap.py', 'scanpy.tl.umap'],
    scanpy_normalize_expression: ['src/scanpy/preprocessing/_normalization.py', 'scanpy.pp.normalize_total'],
    scanpy_quality_control: ['src/scanpy/preprocessing/_qc.py', 'scanpy.pp.calculate_qc_metrics'],
    scanpy_rank_marker_genes: ['src/scanpy/tools/_rank_genes_groups.py', 'scanpy.tl.rank_genes_groups'],
    scanpy_reduce_dimensions: ['src/scanpy/preprocessing/_pca/__init__.py', 'scanpy.pp.pca'],
    scanpy_select_variable_genes: ['src/scanpy/preprocessing/_highly_variable_genes.py', 'scanpy.pp.highly_variable_genes'],
  },
} as const
