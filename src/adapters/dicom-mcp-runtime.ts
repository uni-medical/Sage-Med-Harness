// LOCKED: false
import type { InstallPlanDetails } from '../install/types.js'

export const DICOM_MCP_CONFIG_ENV = 'DICOM_MCP_CONFIG_PATH'

/** Launch the reviewed wheel's original server with a local configuration reference. */
export function dicomMcpConfiguredLaunch(command: string, details: InstallPlanDetails, args: readonly string[]) {
  if (details.providerKind !== 'pypi' || details.packageName !== 'dicom-mcp' || details.version !== '0.1.1'
    || details.entrypoint !== 'dicom-mcp' || details.integrity !== 'sha256:5ddcdf8ded8d5008847fc3a35d76fc1d634e351fc042e80b9c7210ba59e2c34b'
    || details.serverName !== 'dicom-mcp-configured' || args.length > 0
    || !details.requiredEnvRefs?.includes(DICOM_MCP_CONFIG_ENV)) return undefined

  const script = String.raw`import os, pathlib, stat

path = pathlib.Path(os.environ.get(${JSON.stringify(DICOM_MCP_CONFIG_ENV)}, ''))
try:
    if not path.is_absolute() or path.drive.startswith('\\\\') or path.resolve(strict=True) != path:
        raise ValueError()
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_size > 1024 * 1024:
        raise ValueError()
except (OSError, RuntimeError, ValueError):
    raise SystemExit('Set ${DICOM_MCP_CONFIG_ENV} to an absolute, regular local configuration file.') from None

import yaml
from dicom_mcp.server import create_dicom_mcp_server

try:
    server = create_dicom_mcp_server(str(path))
except (OSError, ValueError, yaml.YAMLError):
    raise SystemExit('DICOM MCP could not load the configured YAML.') from None

server.run('stdio')`
  return { command, args: ['-B', '-I', '-X', 'utf8', '-c', script] }
}
