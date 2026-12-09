// Reviewed Linux x86-64 CPython 3.13 inputs for the MACS3 source build.
export const toolUniverseMacs3BuildWheels = [
  {
    filename: 'cloudpickle-3.1.3-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/a4/42/3b121b42b114919ffc6195a81c1c7065a465f62f46477fbdb87a07699e51/cloudpickle-3.1.3-py3-none-any.whl',
    integrity: 'sha256:1654f4f18e416447210a63c5c25a135d65a292156aa5fa519dfa4baf7726dddb', bytes: 22399,
  },
  {
    filename: 'cython-3.2.3-cp313-cp313-manylinux2014_x86_64.manylinux_2_17_x86_64.manylinux_2_28_x86_64.whl',
    url: 'https://files.pythonhosted.org/packages/48/fe/f5d560e3a2eb1891d55f465d17437179d9f5fbd4f46aebf2c00d01fa5e80/cython-3.2.3-cp313-cp313-manylinux2014_x86_64.manylinux_2_17_x86_64.manylinux_2_28_x86_64.whl',
    integrity: 'sha256:73afc824896ffaf22bf8122d0a7107f0120e3188a353bdcfa92317fc0d9a87ce', bytes: 3375222,
  },
  {
    filename: 'hmmlearn-0.3.3-cp313-cp313-manylinux_2_17_x86_64.manylinux2014_x86_64.whl',
    url: 'https://files.pythonhosted.org/packages/88/99/a0397750ee53ef7e6c18b82eec4bee41450216a59bd73153855eda8c2d22/hmmlearn-0.3.3-cp313-cp313-manylinux_2_17_x86_64.manylinux2014_x86_64.whl',
    integrity: 'sha256:491f3bd9e3c01fa1201057e1de2c87039fed0e225ad562111ad4a0e25c40ef00', bytes: 165968,
  },
  {
    filename: 'joblib-1.6.0-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/18/53/84099323c2ec4be98d935f63c033ac4151ee83836ca1050ede3b3aadf155/joblib-1.6.0-py3-none-any.whl',
    integrity: 'sha256:3dbbf9f6e4b592a2357b854608e980fe6390d131d7a82f011a377ef2ebef7aba', bytes: 306115,
  },
  {
    filename: 'numpy-2.5.5-cp313-cp313-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl',
    url: 'https://files.pythonhosted.org/packages/40/d6/68dd5a83914bbcaf32b3165993f7955979916708cb0156d1e28231e18803/numpy-2.5.5-cp313-cp313-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl',
    integrity: 'sha256:824025655df929268bfe6b47ed91a00d14209a6f760847cf150be446829e1ce4', bytes: 15713899,
  },
  {
    filename: 'scikit_learn-1.8.0-cp313-cp313-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl',
    url: 'https://files.pythonhosted.org/packages/38/cf/06896db3f71c75902a8e9943b444a56e727418f6b4b4a90c98c934f51ed4/scikit_learn-1.8.0-cp313-cp313-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl',
    integrity: 'sha256:8fdf95767f989b0cfedb85f7ed8ca215d4be728031f56ff5a519ee1e3276dc2e', bytes: 8900022,
  },
  {
    filename: 'scipy-1.18.1-cp313-cp313-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl',
    url: 'https://files.pythonhosted.org/packages/41/48/6450ed9243315322bbc19ac57b9b70d66a20bf1d38d124c96bc4bf6af9ea/scipy-1.18.1-cp313-cp313-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl',
    integrity: 'sha256:fdaf5ea890a6183d0565f51a61799d67081bd5b1cf03c5f4b3fd3732108625c9', bytes: 35312578,
  },
  {
    filename: 'setuptools-80.9.0-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/a3/dc/17031897dae0efacfea57dfd3a82fdd2a2aeb58e0ff71b77b87e44edc772/setuptools-80.9.0-py3-none-any.whl',
    integrity: 'sha256:062d34222ad13e0cc312a4c02d73f059e86a4acbfbdea8f8f76b28c99f306922', bytes: 1201486,
  },
  {
    filename: 'threadpoolctl-3.8.0-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/54/1b/831f2de4840a25db1dd7b1afea433ccafe6bb10aca07e13264f2079462d0/threadpoolctl-3.8.0-py3-none-any.whl',
    integrity: 'sha256:f1b49c82704d50f13ffae019c727b0fa4f6791a58f48f06a09c45face1be66da', bytes: 32091,
  },
  {
    filename: 'wheel-0.45.1-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/0b/2c/87f3254fd8ffd29e4c02732eee68a83a1d3c346ae39bc6822dcbcb697f2b/wheel-0.45.1-py3-none-any.whl',
    integrity: 'sha256:708e7481cc80179af0e556bbf0cc00b8444c7321e2700b8d8580231d13017248', bytes: 72494,
  },
] as const

export const toolUniverseMacs3Source = {
  filename: 'macs3-3.0.4.tar.gz',
  url: 'https://files.pythonhosted.org/packages/d5/fc/7c5e99b12260372918521d52e3749b14ffc277b092a959bbe04550425e49/macs3-3.0.4.tar.gz',
  integrity: 'sha256:1c2c9cc219d136b026b5e517dcbc518c3f76b9c864b8b52f00c7902f11070aef', bytes: 713785,
} as const

export const toolUniverseCykhashSource = {
  filename: 'cykhash-2.0.1.tar.gz',
  url: 'https://files.pythonhosted.org/packages/a5/24/bc570e0f3bb769ebdc178dce52b5be3575ced0c8135a32f0299dff2c138e/cykhash-2.0.1.tar.gz',
  integrity: 'sha256:b4794bc9f549114d8cf1d856d9f64e08ff5f246bf043cf369fdb414e9ceb97f7', bytes: 44895,
} as const
